/** All settings come from env so the same build runs at every branch. */
function req(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`Missing env ${name}`);
  return v;
}

/**
 * Control-channel secrets. The FreeSWITCH ESL ("ClueCon") and drachtio ("cymru") defaults are
 * public: anyone reaching those ports could originate calls or drop conferences. Outside
 * development they must be set, and set to something else.
 */
function secret(name: string, publicDefault: string): string {
  const v = process.env[name];
  if (process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test") return v || publicDefault;
  if (!v || v === publicDefault || v === "change-me" || v.length < 16) {
    throw new Error(`${name} must be set to a private value of at least 16 characters`);
  }
  return v;
}

const srtp = req("BRIDGE_SRTP", "mandatory");
if (srtp !== "mandatory" && srtp !== "off") throw new Error("BRIDGE_SRTP must be mandatory or off");
const srtpSuite = req("BRIDGE_SRTP_SUITE", "AES_CM_128_HMAC_SHA1_80");
if (srtpSuite !== "AES_CM_128_HMAC_SHA1_80" && srtpSuite !== "AEAD_AES_256_GCM") {
  throw new Error("Unsupported BRIDGE_SRTP_SUITE");
}
if (srtp === "off" && process.env.BRIDGE_SRTP_SUITE !== undefined) {
  throw new Error("BRIDGE_SRTP_SUITE requires BRIDGE_SRTP=mandatory");
}

export const config = {
  /** Branch/site id, used for branch-to-branch routing and logs. */
  site: req("BRIDGE_SITE", "hq"),
  http: { port: Number(req("BRIDGE_HTTP_PORT", "4600")) },
  /** IP that FreeSWITCH can reach mediasoup PlainTransports on. */
  rtp: {
    listenIp: req("BRIDGE_RTP_LISTEN_IP", "0.0.0.0"),
    announcedIp: req("BRIDGE_RTP_ANNOUNCED_IP", "127.0.0.1"),
  },
  freeswitch: {
    sipHost: req("FS_SIP_HOST", "127.0.0.1:5090"), // the 'qsvc-bridge' sofia profile (ACL-trusted)
    eslHost: req("FS_ESL_HOST", "127.0.0.1"),
    eslPort: Number(req("FS_ESL_PORT", "8021")),
    eslPassword: secret("FS_ESL_PASSWORD", "ClueCon"),
    conferenceProfile: req("FS_CONF_PROFILE", "qsvc"),
  },
  drachtio: {
    host: req("DRACHTIO_HOST", "127.0.0.1"),
    port: Number(req("DRACHTIO_PORT", "9022")),
    secret: secret("DRACHTIO_SECRET", "cymru"),
  },
  /** "mandatory" = SRTP (SDES) on the SFU<->MCU leg, "off" = plain RTP (lab only). */
  srtp,
  srtpSuite: srtpSuite as "AES_CM_128_HMAC_SHA1_80" | "AEAD_AES_256_GCM",
  /** Video codec on the SFU<->MCU leg. FreeSWITCH transcodes to H.264/H.263 for Poly. */
  legVideoCodec: req("BRIDGE_LEG_VIDEO_CODEC", "VP8") as "VP8" | "H264",
  /** Shared secret QSVC's MCU service uses to call this bridge. */
  apiToken: req("BRIDGE_API_TOKEN", ""),
  /** Base URL of the signaling service (internal RPC). */
  signalingUrl: req("SIGNALING_URL", "http://127.0.0.1:4001"),
};
