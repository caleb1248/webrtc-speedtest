/// <reference lib="dom" />
// Client side of the shared signaling server. Every app connects through here.

// Must run before any request so Apps Script deployments proxy signaling.
import './fetch-patch';
import { longPoll } from './long-poll/client';

// Connects to the named app on the server and resolves with an open data channel (labelled with the app name).
export async function connect(app: string): Promise<RTCDataChannel> {
  const iceServers: RTCIceServer[] = [{ urls: 'stun:stun.l.google.com:19302' }];
  console.log('fetching /ice');
  try {
    const turn = await fetch('/ice');
    if (turn.ok) iceServers.push(...(await turn.json()).iceServers);
    else console.warn('TURN unavailable, falling back to STUN only');
  } catch (e) {
    console.warn('TURN fetch failed, falling back to STUN only', e);
  }

  console.log('init pc');

  const pc = new RTCPeerConnection({ iceServers });
  const channel = pc.createDataChannel(app);

  // Trickle ICE over HTTP: send the offer immediately and candidates as they're found,
  // so slow or unreachable STUN/TURN servers don't hold up the connection.
  // Candidates found before the server assigns a session id wait here until the offer is answered.
  let sessionId: string | null = null;
  const pendingCandidates: RTCIceCandidateInit[] = [];
  const sendCandidate = (candidate: RTCIceCandidateInit) => {
    console.log('signal candidate', candidate);
    fetch(`/signal/${sessionId}/candidate`, {
      method: 'POST',
      body: JSON.stringify(candidate),
    }).catch((e) => console.warn('failed to send candidate', e));
  };
  const polling = new AbortController();

  try {
    await new Promise<void>((resolve, reject) => {
      pc.onicecandidate = (e) => {
        console.log('onicecandidate');
        if (!e.candidate) return;
        const candidate = e.candidate.toJSON();
        if (sessionId) sendCandidate(candidate);
        else pendingCandidates.push(candidate);
      };
      pc.onicecandidateerror = (e) =>
        console.warn('ice candidate error', e.url, e.errorText);

      channel.onopen = () => resolve();
      pc.onconnectionstatechange = async () => {
        if (pc.connectionState === 'failed') {
          console.error(Object.fromEntries((await pc.getStats()).entries()));
          reject(new Error('Connection failed'));
        }
      };

      (async () => {
        await pc.setLocalDescription(await pc.createOffer());
        console.log('signal offer');
        const res = await fetch('/signal', {
          method: 'POST',
          body: JSON.stringify({ app, sdp: pc.localDescription }),
        });
        if (!res.ok) throw new Error('Signaling failed');
        const answer: { id: string; sdp: RTCSessionDescriptionInit } =
          await res.json();
        await pc.setRemoteDescription(answer.sdp);

        sessionId = answer.id;
        pendingCandidates.splice(0).forEach(sendCandidate);

        // Polling starts after the answer is set, so candidates are never added before it.
        await longPoll<RTCIceCandidateInit>(
          `/signal/${sessionId}/poll`,
          (candidate) => pc.addIceCandidate(candidate),
          polling.signal,
        );
      })().catch(reject);
    });
  } catch (e) {
    pc.close();
    throw e;
  } finally {
    // Ending the session also releases any poll still held open on the server,
    // which matters when an uncancellable Apps Script call is waiting on it.
    polling.abort();
    if (sessionId) fetch(`/signal/${sessionId}/delete`);
  }

  return channel;
}
