import http2 from "node:http2";
import { buffer } from "node:stream/consumers";
// Android Emulator v2 AudioService. Send one local test phrase as an AudioChunk.
// No host microphone or external speech service is involved.
const pcm = await buffer(process.stdin);
if (!pcm.length || pcm.length > 320000 || pcm.length % 2)
  throw Error("Expected up to ten seconds of mono PCM16");
process.exitCode = 1;
const cl = http2.connect("http://127.0.0.1:" + Number(process.argv[2]));
const st = cl.request({
  ":method": "POST",
  ":path": "/android.emulation.v2.AudioService/InjectAudioClip",
  "content-type": "application/grpc",
  te: "trailers",
});
const status = (h) => {
  if (h["grpc-status"] !== undefined) {
    if (h["grpc-status"] !== "0") console.error(h["grpc-message"]);
    process.exitCode = Number(h["grpc-status"]);
  }
};
st.on("response", status)
  .on("trailers", status)
  .on("end", () => cl.close())
  .resume();
st.setTimeout(15000, () => cl.destroy(new Error("Emulator audio timed out")));
// Protobuf fields 2–4 specify 16000 Hz, one channel and signed PCM16.
// Field 1 is a length-delimited byte array inside the gRPC message.
let n = pcm.length,
  size = [];
while (n > 127) {
  size.push(128 | (n & 127));
  n >>= 7;
}
const bytes = Buffer.concat([
  Buffer.from([16, 128, 125, 24, 1, 32, 1, 10, ...size, n]),
  pcm,
]);
const head = Buffer.alloc(5);
head.writeUInt32BE(bytes.length, 1);
st.end(Buffer.concat([head, bytes]));
