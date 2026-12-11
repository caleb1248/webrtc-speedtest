import OpenAI from 'openai';
import { timingSafeEqual } from 'node:crypto';
import type { RTCDataChannel } from 'werift';
export { default as page } from './index.html';

// Any chat model; OPENAI_BASE_URL also works, for OpenAI-compatible servers.
const MODEL = process.env.OPENAI_MODEL || 'deepseek/deepseek-v4.1-flash';
console.log(
  Bun.color('yellow', 'ansi-16') + 'The current model is',
  MODEL + '\x1b[0m;',
);
const SYSTEM =
  'You are a helpful assistant. Answer in Markdown when formatting helps. Write math in LaTeX: wrap inline math in $...$ and display math in $$...$$.';
// Wrong passwords are answered slowly, and each connection gets one attempt, to slow down guessing.
const AUTH_FAILURE_DELAY_MS = 2000;
// Images are re-encoded smaller by the client, so these only stop abuse.
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_IMAGES_PER_MESSAGE = 4;
const IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

// Channel protocol: JSON text messages both ways. Nothing reaches the API until the client has sent the
// right password, since every message costs money on the server's key.
// An image is announced with "image", then its bytes follow as binary messages (a message can't be over
// 64 KiB); the ordered channel guarantees they all arrive before the "send" they belong to.
type ClientMessage =
  | { type: 'auth'; password: string }
  | { type: 'image'; mime: string; size: number }
  | { type: 'send'; text: string; webSearch?: boolean }
  | { type: 'stop' };

const sha256 = (s: string) => new Bun.CryptoHasher('sha256').update(s).digest();

function checkPassword(password: unknown) {
  const expected = process.env.CHAT_PASSWORD;
  // Fail closed: with no password configured, nobody gets in.
  if (!expected || typeof password !== 'string') return false;
  // Comparing fixed-length digests keeps the check constant-time whatever the guess's length.
  return timingSafeEqual(sha256(password), sha256(expected));
}

// Created on first use so the server starts without credentials when nobody chats.
let client: OpenAI | null = null;

export const server = {
  onChannel(channel: RTCDataChannel) {
    let authenticated = false;
    let attempted = false;
    // One conversation per channel, only ever appended to.
    const messages: OpenAI.ChatCompletionMessageParam[] = [
      { role: 'system', content: SYSTEM },
    ];
    // Aborts the reply in progress, or null when there isn't one.
    let current: AbortController | null = null;
    // Images received for the next "send", and the one whose bytes are still arriving.
    let images: { mime: string; data: Buffer }[] = [];
    let incoming: {
      mime: string;
      size: number;
      chunks: Buffer[];
      received: number;
    } | null = null;
    // Set when an upload is refused: the rest of that message, up to and including its "send", is ignored.
    let rejected = false;

    const sendJson = (msg: object) => {
      if (channel.readyState === 'open') channel.send(JSON.stringify(msg));
    };

    const reply = async (webSearch: boolean) => {
      client ??= new OpenAI({
        baseURL: 'https://openrouter.ai/api/v1',
        apiKey: process.env.OPENROUTER_API_KEY,
      });
      const abort = new AbortController();
      current = abort;
      let text = '';
      let refusal = '';
      // Web results the reply cites, by URL, listed under it once it's done.
      const sources = new Map<string, string>();

      try {
        const stream = await client.chat.completions.create(
          {
            model: MODEL,
            messages,
            stream: true,
            // OpenRouter runs the search itself (the model decides when to), so there's no tool loop here.
            ...(webSearch && {
              tools: [
                {
                  type: 'openrouter:web_search',
                  parameters: { max_results: 5 },
                } as unknown as OpenAI.ChatCompletionTool,
              ],
            }),
            // @ts-ignore
            provider: {
              only: ['coreweave/fp8'],
              allow_fallbacks: false,
            },
          },
          { signal: abort.signal },
        );
        for await (const chunk of stream) {
          const delta = chunk.choices[0]?.delta;
          // A refusal streams in pieces like content does.
          if (delta?.refusal) refusal += delta.refusal;
          // Not in the SDK's types: citations arrive as OpenAI-style url_citation annotations.
          const annotations = (delta as { annotations?: unknown[] } | undefined)
            ?.annotations;
          for (const a of annotations ?? []) {
            const c = (a as { url_citation?: { url?: string; title?: string } })
              .url_citation;
            if (c?.url && !sources.has(c.url)) sources.set(c.url, c.title || c.url);
          }
          if (delta?.content) {
            text += delta.content;
            sendJson({ type: 'delta', text: delta.content });
          }
        }
        if (refusal) {
          sendJson({ type: 'error', message: refusal });
          return;
        }
        if (sources.size) {
          const list = [...sources]
            .map(([url, title]) => `- [${title.replace(/[[\]]/g, '')}](<${url}>)`)
            .join('\n');
          const footer = `${text ? '\n\n' : ''}**Sources**\n\n${list}`;
          text += footer;
          sendJson({ type: 'delta', text: footer });
        }
        messages.push({ role: 'assistant', content: text });
        sendJson({ type: 'done' });
      } catch (err) {
        // A stopped reply isn't added to the history; the next message just follows the unanswered one.
        if (err instanceof OpenAI.APIUserAbortError) sendJson({ type: 'done' });
        else if (err instanceof OpenAI.APIError) {
          console.error('chat: API error', err.status, err.message);
          sendJson({
            type: 'error',
            message: `API error ${err.status ?? ''}`.trim(),
          });
        } else {
          console.error('chat:', err);
          sendJson({ type: 'error', message: 'Something went wrong.' });
        }
      } finally {
        current = null;
      }
    };

    // Drops everything uploaded for the next message, after the client broke the protocol.
    const rejectImages = (message: string) => {
      images = [];
      incoming = null;
      rejected = true;
      sendJson({ type: 'error', message });
    };

    channel.onMessage.subscribe(async (data) => {
      if (typeof data !== 'string') {
        if (!authenticated || rejected || !incoming) return;
        incoming.chunks.push(data);
        incoming.received += data.length;
        if (incoming.received > incoming.size)
          return rejectImages('Image was larger than announced.');
        if (incoming.received === incoming.size) {
          images.push({
            mime: incoming.mime,
            data: Buffer.concat(incoming.chunks),
          });
          incoming = null;
        }
        return;
      }
      let msg: ClientMessage;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }

      switch (msg.type) {
        case 'auth':
          if (attempted) return;
          attempted = true;
          if (!checkPassword(msg.password)) {
            await Bun.sleep(AUTH_FAILURE_DELAY_MS);
            sendJson({ type: 'auth-failed' });
            channel.close();
            return;
          }
          authenticated = true;
          sendJson({ type: 'auth-ok' });
          break;

        case 'image':
          if (!authenticated || rejected) return;
          if (incoming) return rejectImages('Image upload was interrupted.');
          if (!IMAGE_TYPES.has(msg.mime))
            return rejectImages('Unsupported image type.');
          if (
            !Number.isInteger(msg.size) ||
            msg.size <= 0 ||
            msg.size > MAX_IMAGE_BYTES
          )
            return rejectImages('Image is too large.');
          if (images.length >= MAX_IMAGES_PER_MESSAGE)
            return rejectImages(
              `At most ${MAX_IMAGES_PER_MESSAGE} images per message.`,
            );
          incoming = {
            mime: msg.mime,
            size: msg.size,
            chunks: [],
            received: 0,
          };
          break;

        case 'send': {
          // Images always belong to this send, whether or not it's accepted.
          const attached = images;
          const wasRejected = rejected;
          const incomplete = incoming !== null;
          images = [];
          incoming = null;
          rejected = false;
          // A rejection already told the client; an incomplete upload hasn't been reported yet.
          if (wasRejected) return;
          if (incomplete) {
            if (authenticated)
              sendJson({
                type: 'error',
                message: 'Image upload was incomplete.',
              });
            return;
          }
          // One reply at a time; the client waits for "done" or "error" before sending again.
          if (!authenticated || current || typeof msg.text !== 'string') return;
          if (!msg.text.trim() && !attached.length) return;
          messages.push({
            role: 'user',
            content: attached.length
              ? [
                  ...(msg.text.trim()
                    ? [{ type: 'text' as const, text: msg.text }]
                    : []),
                  ...attached.map((img) => ({
                    type: 'image_url' as const,
                    image_url: {
                      url: `data:${img.mime};base64,${img.data.toString('base64')}`,
                    },
                  })),
                ]
              : msg.text,
          });
          reply(msg.webSearch === true);
          break;
        }

        case 'stop':
          current?.abort();
          break;
      }
    });

    channel.stateChanged.subscribe((state) => {
      if (state === 'closed') current?.abort();
    });
  },
};
