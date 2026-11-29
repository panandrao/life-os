Deno.serve(() =>
  new Response("Gone. The app lives at https://panandrao.github.io/life-os/", {
    status: 410,
    headers: { "Content-Type": "text/plain" },
  })
);
