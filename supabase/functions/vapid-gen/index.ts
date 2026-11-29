// Retired. This function used to generate VAPID key pairs for web push. The pair in use is stored in the
// VAPID_JWKS secret read by push-send, so nothing needs this any more. It is kept only as a stub until it is
// deleted in the Supabase dashboard (Edge Functions), after which this folder can be removed too.
Deno.serve(() =>
  new Response("Gone. This function has been retired.", {
    status: 410,
    headers: { "Content-Type": "text/plain" },
  })
);
