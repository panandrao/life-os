import * as webpush from "jsr:@negrel/webpush";

// The real trigger key lives only in the deployed function (this repo is public). Replace before deploying from here.
const GEN_KEY = "REPLACE_WITH_GEN_KEY";

function b64url(buf: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  if (url.searchParams.get("key") !== GEN_KEY) return new Response("no", { status: 401 });
  const pair = await webpush.generateVapidKeys({ extractable: true });
  const jwks = await webpush.exportVapidKeys(pair);
  const raw = await crypto.subtle.exportKey("raw", pair.publicKey);
  return new Response(JSON.stringify({ jwks, appServerKey: b64url(raw) }), {
    headers: { "Content-Type": "application/json" },
  });
});
