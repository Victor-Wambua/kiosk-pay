// Measures PBKDF2-SHA256 (WebCrypto, the same API the Worker uses) at several iteration counts.
// Run: node scripts/measure-pin-hash.mjs
// This measures Node on the machine it runs on, not a Cloudflare server; see docs/DECISIONS.md.
const enc = new TextEncoder();
const counts = [1000, 5000, 10000, 20000, 50000, 100000];
const salt = crypto.getRandomValues(new Uint8Array(16));
const key = await crypto.subtle.importKey('raw', enc.encode('pepper-mac-of-123456'), 'PBKDF2', false, ['deriveBits']);
for (const iterations of counts) {
  // warm up
  for (let i = 0; i < 3; i++)
    await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  const runs = 30;
  const times = [];
  for (let i = 0; i < runs; i++) {
    const t = performance.now();
    await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
    times.push(performance.now() - t);
  }
  times.sort((a, b) => a - b);
  const med = times[Math.floor(runs / 2)];
  const p95 = times[Math.floor(runs * 0.95)];
  console.log(`${String(iterations).padStart(6)} iterations: median ${med.toFixed(2)} ms, p95 ${p95.toFixed(2)} ms`);
}
