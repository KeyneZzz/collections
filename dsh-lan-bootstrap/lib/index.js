/**
 * dsh-lan-bootstrap — served-page bootstrap for the reverse-proxied DSH web UI.
 *
 * A dsh page served on a non-loopback origin (reverse-proxy domain, LAN IP)
 * degrades two ways: connection clients fall back to the browser hostname for
 * `isLoopback`, so Host-backed settings clients drop to in-memory mode
 * (models/settings pages unusable); and on plain-HTTP origins
 * `crypto.randomUUID` exists only in secure contexts, so RPC id minting
 * throws. HTTPS and gateway authentication do not change either check.
 *
 * This plugin uses the webserver's documented `tapIndex` extension point to
 * inject a small bootstrap as the first script in <head>, before the
 * `__DSH_BOOT__` manifest and the shell entry bundle. The bootstrap declares
 * that this trusted remote browser owns the authenticated Host surface while
 * retaining ordinary HTTP fetch transport, and fills `crypto.randomUUID` on
 * insecure origins. Bind host and Host trust stay with stock config (the
 * profile-layer webserver row pins the loopback bind behind the local
 * forwarder; the CLI `--trusted-host` declares the domain authority).
 *
 * Removing this row from cordis.patch.yml restores the original page exactly
 * (ctx.effect disposes the tap on row teardown).
 */

const BOOTSTRAP_SCRIPT =
  '<script>(function(){var g=globalThis;'
  + 'if(!g.__DSH_TRANSPORT__){g.__DSH_TRANSPORT__={'
  + 'ownsHost:true,fetch:function(input,init){return g.fetch(input,init)}}}'
  + 'var c=g.crypto;if(!c){try{c=g.crypto={}}catch(e){return}}'
  + 'if(typeof c.randomUUID==="function")return;'
  + 'c.randomUUID=function(){var b=new Uint8Array(16);c.getRandomValues(b);'
  + 'b[6]=b[6]&15|64;b[8]=b[8]&63|128;var h="";'
  + 'for(var i=0;i<16;i++){h+=b[i].toString(16).padStart(2,"0")}'
  + 'return h.slice(0,8)+"-"+h.slice(8,12)+"-"+h.slice(12,16)+"-"+h.slice(16,20)+"-"+h.slice(20)}})();</script>'

/** Marker comment so the injected script is greppable in served HTML. */
const MARKER = '<!--dsh-lan-bootstrap-->'

/** Inject the bootstrap as the first child of <head> (runs before everything). */
function injectBootstrap(html) {
  const head = html.indexOf('<head>')
  if (head === -1) return html
  return html.slice(0, head + 6) + MARKER + BOOTSTRAP_SCRIPT + html.slice(head + 6)
}

/**
 * Host plugin body: register the index tap on the webServer service.
 * `inject` holds activation until the webserver row is active — at cold boot
 * this row could otherwise run before webServer exists and silently no-op.
 * A non-web tree never satisfies the dependency, so this row simply stays
 * pending there.
 */
export const inject = ['webServer']

function apply(ctx) {
  ctx.effect(() => ctx.webServer.tapIndex(injectBootstrap), 'lan-bootstrap: trusted remote bootstrap')
}

export { apply, injectBootstrap }
