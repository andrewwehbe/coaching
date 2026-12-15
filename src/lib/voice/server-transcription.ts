/**
 * ============================================================
 * HOOK: server-side transcription. NOT IMPLEMENTED.
 * ============================================================
 *
 * Today speech-to-text runs in the browser (Web Speech API). That is free
 * and live, but it is missing on some browsers (notably iPhone home-screen
 * PWAs on some iOS versions and Firefox), and it is weak on Lebanese
 * Arabic and Arabic-English mixing.
 *
 * To add a server transcriber later (Whisper, Deepgram, ...):
 *   1. Record audio with MediaRecorder in use-voice-capture.ts (the mic
 *      stream is already open there for the waveform).
 *   2. POST the blob to a new /api/client/voice/transcribe route that
 *      checks the session cookie exactly like /api/client/voice/parse.
 *   3. Flip SERVER_TRANSCRIPTION_ENABLED and send the returned text through
 *      the same parse route, so nothing downstream changes.
 *
 * There is no transcription key for this app yet, so it stays off.
 */
export const SERVER_TRANSCRIPTION_ENABLED = false;
