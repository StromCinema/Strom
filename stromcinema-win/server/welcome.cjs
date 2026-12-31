// First start: "How will you use Strøm on this PC?" (server and player / player only / server only), and the
// "Watch anywhere with Strøm Web" box shown once a server is set up (also from the tray menu and the settings).
// The page runs in a small window of the desktop app; it saves through /api/mode and tells the app with
// window.stromDesktop.welcomeDone(mode) so the app can open the right windows.

const MODES = ['both', 'server', 'player'];

/** this PC's way of running; older configs only knew serverOnly */
function modeOf(config) {
  if (MODES.includes(config.mode)) return config.mode;
  if (config.serverOnly) return 'server';
  return (config.libraryPaths || []).length ? 'both' : '';   // '' = not chosen yet (first start)
}

/** Player only can be chosen (player-main.cjs and player-shell.cjs); false would show it as COMING SOON again */
const PLAYER_READY = true;

// Keep the demo available on an unconfigured PC, without changing its server mode or adding sample folders.
const startsInDemo = (config) => config.demoUntilConfigured === true && !(config.libraryPaths || []).length;

const WELCOME_HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Welcome to Strøm</title>
<style>
*,*::before,*::after{box-sizing:border-box}
body{margin:0;font:16px system-ui,"Segoe UI",sans-serif;background:#0c0918;color:#f5f0ff;min-height:100vh;display:flex;align-items:center;justify-content:center}
.card{width:min(760px,92vw);padding:34px 38px 30px}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;letter-spacing:3px;margin-bottom:26px}
.brand i{font-style:normal;width:32px;height:32px;border-radius:9px;background:#6c48ec;display:grid;place-items:center;letter-spacing:0}
h1{font-size:28px;margin:0 0 8px}.lead{color:#9b91b5;margin:0 0 24px;line-height:1.5}
.modes{display:grid;gap:12px}
.mode{all:unset;box-sizing:border-box;display:grid;grid-template-columns:52px 1fr;gap:16px;align-items:center;padding:18px 20px;border:1px solid #2e2450;border-radius:14px;background:#130e26;cursor:pointer}
.mode:hover,.mode:focus-visible{border-color:#8d6bff;background:#1d1636}
.mode[aria-disabled=true]{opacity:.5;cursor:default}.mode[aria-disabled=true]:hover{border-color:#2e2450;background:#130e26}
.mode .ic{width:52px;height:52px;border-radius:12px;background:#221a44;display:grid;place-items:center}
.mode .ic svg{width:28px;height:28px;fill:none;stroke:#b9a8ff;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.mode b{display:block;font-size:18px;margin-bottom:4px}.mode span{color:#b3a8d4;line-height:1.45}
.mode em{font-style:normal;font-size:12px;font-weight:700;color:#e8b04b;margin-left:8px;letter-spacing:.5px}
.choices{display:grid;gap:12px;margin:0 0 16px}
.choice{display:grid;grid-template-columns:1fr auto;gap:16px;align-items:center;padding:18px 20px;border:1px solid #2e2450;border-radius:14px;background:#130e26;cursor:pointer}
.choice b{display:block;font-size:18px;margin-bottom:6px}.choice small{color:#b3a8d4;line-height:1.5;font-size:15px;display:block}
.choice input{width:24px;height:24px;accent-color:#6c48ec;cursor:pointer}.choice:has(input:disabled){opacity:.55;cursor:default}
.cloud-note{font-size:14px;line-height:1.45;color:#b3a8d4;margin:0 0 16px}.cloud-note strong{color:#f5f0ff}.cloud-note a{color:#b9a8ff}
#vCloud .lead{margin-bottom:16px}#vCloud .choice{padding:14px 18px}
.cloud-status{color:#9fe3a0;background:#172b25;border-radius:10px;padding:12px 16px;margin:0 0 16px;font-weight:600}
#startError{color:#ffb6b6;margin:10px 0}
.start-options{display:grid;gap:12px}
.start-option{display:grid;gap:10px;padding:18px 20px;border:1px solid #2e2450;border-radius:14px;background:#130e26}
.start-option.recommended{border-color:#7656de;background:#211936}
.start-option h2{font-size:19px;margin:0}.start-option p{color:#b3a8d4;line-height:1.45;margin:0}
.start-option button{width:100%;margin-top:4px}button:disabled{opacity:.55;cursor:default}
.note{color:#7d7399;font-size:14px;margin:18px 2px 0}
.code{display:flex;align-items:center;gap:14px;margin:6px 0 20px;padding:16px 18px;border:1px solid #2e2450;border-radius:14px;background:#130e26}
.code .k{color:#9b91b5;font-size:14px}.code .v{font-size:26px;font-weight:700;letter-spacing:2px;font-variant-numeric:tabular-nums}
.url{color:#b9a8ff;word-break:break-all}
.steps{margin:0 0 22px;padding-left:22px;line-height:1.7;color:#d8d0f5}
.btns{display:flex;gap:10px;flex-wrap:wrap}
button{padding:12px 24px;border:0;border-radius:10px;background:#2a2050;color:#fff;font:inherit;font-weight:700;cursor:pointer}
button.primary{background:#6c48ec}button:focus-visible{outline:3px solid #b9a8ff;outline-offset:2px}
#msg{color:#9fe3a0;margin-left:6px;align-self:center}
[hidden]{display:none!important}
.privacy{margin:22px 0 0;font-size:13px}.privacy a{color:#8a80a8;text-decoration:none}.privacy a:hover{color:#d8d0f5}</style></head><body><div class="card">
<div class="brand"><i>S</i>STRØM</div>

<section id="vMode" hidden>
<h1>How will you use Strøm on this PC?</h1>
<p class="lead">You can change this later in Settings.</p>
<div class="modes">
<button class="mode" data-mode="both"><span class="ic"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/><path d="M10 8l4 2-4 2z"/></svg></span><span><b>Server and player</b><span>My films are on this PC, and I also watch here.</span></span></button>
<button class="mode" data-mode="player"><span class="ic"><svg viewBox="0 0 24 24"><rect x="2.5" y="5" width="19" height="12" rx="2"/><path d="M7 20h10"/><circle cx="12" cy="11" r="2.5"/></svg></span><span><b>Player only<em id="soon" hidden>COMING SOON</em></b><span>I watch here; my films are on another PC. Good for a home theater PC or a projector. Strøm finds your server on the network.</span></span></button>
<button class="mode" data-mode="server"><span class="ic"><svg viewBox="0 0 24 24"><rect x="4" y="3.5" width="16" height="7" rx="1.5"/><rect x="4" y="13.5" width="16" height="7" rx="1.5"/><path d="M8 7h.01M8 17h.01"/></svg></span><span><b>Server only</b><span>This PC shares my films. I watch on TVs, phones and other PCs. Strøm runs quietly in the system tray.</span></span></button>
</div>
<p class="note">Not sure? Choose <b>Server and player</b>.</p>
</section>

<section id="vCloud" hidden>
<h1>Strøm Cloud</h1>
<p class="lead">Enjoy your movie library wherever you are and share it with friends and family.</p>
<div class="choices">
<label class="choice"><span><b>Remote access</b><small>Watch away from home with Strøm Web and share with friends you approve. Films stream directly from your PC over an encrypted connection. Shared movie info is included.</small></span><input id="remoteAccess" type="checkbox"></label>
<label class="choice"><span><b>Automatic port forwarding</b><small>Let Strøm configure compatible routers automatically using UPnP, opening the UDP ports for direct connections without manual network setup.</small></span><input id="automaticForwarding" type="checkbox" disabled></label>
</div>
<p class="cloud-status" id="cloudChoiceStatus" role="status">Local network only</p>
<p class="cloud-note"><strong>You're always in control.</strong> You choose who can access your library remotely. Your movies are not stored in the cloud. Change these options at any time in Settings. With Cloud off, add your own TMDB key for movie info and covers. <a href="https://github.com/StromCinema/Strom#str%C3%B8m-cloud--security--privacy" target="_blank" rel="noopener noreferrer">Learn more about security and privacy</a>.</p>
<div class="btns"><button class="primary" id="continueCloud">Continue</button><button id="backMode">Back</button></div>
</section>

<section id="vStart" hidden>
<h1>You're ready to get started</h1>
<p class="lead">Set up your own media library or explore Strøm with our built-in demo collection.</p>
<div class="start-options">
<div class="start-option recommended"><h2>Try the demo</h2><p>Explore the movie shelf, browse different layouts and play sample movies. No setup needed.</p><button class="primary" id="tryDemo">Explore Strøm</button></div>
<div class="start-option"><h2>Set up my library</h2><p>Add your own movie and TV series folders and start building your personal collection.</p><button id="startSetup">Start setup</button></div>
</div>
<p class="note">You can set up your library at any time.</p>
<div class="btns" style="margin-top:12px"><button id="backCloud">Back</button></div>
<p id="startError" role="alert" hidden></p>
</section>

<section id="vWeb" hidden>
<h1>Watch anywhere with Strøm Web</h1>
<p class="lead">Open Strøm Web in any browser – phone, tablet or computer – and enter your server code. You approve the device here once, and your library is there, at home and away.</p>
<div class="code"><div><div class="k">Your server code</div><div class="v" id="webId">…</div></div></div>
<ol class="steps"><li>Open <span class="url" id="webUrl"></span> in a browser.</li><li>Enter the code above.</li><li>Approve the device on this PC when Strøm asks.</li></ol>
<div class="btns"><button class="primary" id="copy">Copy link</button><button id="done">Done</button><span id="msg"></span></div>
<p class="note" id="noCloud" hidden>Strøm Web needs Strøm Cloud. It is still connecting – open this again from the Strøm Web page in Settings in a moment.</p>
</section>

<p class="privacy"><a id="privacyLink" href="#" target="_blank" rel="noopener">Privacy policy</a></p>
</div><script>
const $=(id)=>document.getElementById(id);
const desk=window.stromDesktop||{};
const view=(location.hash||'#mode').slice(1);
(async()=>{
  const s=await (await fetch('/api/welcome')).json();if(s.privacyUrl)$('privacyLink').href=s.privacyUrl;
  if(view==='web'){
    $('vWeb').hidden=false;
    $('webUrl').textContent=s.webUrl||'';
    $('webId').textContent=s.id||'—';
    $('noCloud').hidden=!!s.id;
    fetch('/api/welcome/web-seen',{method:'POST'}).catch(()=>{});
    $('copy').onclick=async()=>{try{await navigator.clipboard.writeText(s.webUrl);$('msg').textContent='Copied.';}catch(e){$('msg').textContent=s.webUrl;}};
    $('done').onclick=()=>desk.closeWelcome?desk.closeWelcome():window.close();
    $('done').focus();
  }else{
    $('vMode').hidden=false;
    const player=document.querySelector('[data-mode=player]');
    if(!s.playerReady){player.setAttribute('aria-disabled','true');$('soon').hidden=false;}
    let selectedMode='';
    const remote=$('remoteAccess'), forwarding=$('automaticForwarding'), next=$('continueCloud');
    remote.checked=!!s.remoteAccess; forwarding.checked=!!s.automaticForwarding;
    function choicesChanged(){
      forwarding.disabled=!remote.checked;
      if(!remote.checked)forwarding.checked=false;
      $('cloudChoiceStatus').textContent=!remote.checked?'Local network only':forwarding.checked?'Remote access · automatic port forwarding':'Remote access · no automatic port forwarding';
    }
    remote.onchange=forwarding.onchange=choicesChanged;choicesChanged();
    let saving=false;
    async function finish(mode, choices){
      if(saving)return;
      saving=true;
      for(const id of ['continueCloud','backMode','tryDemo','startSetup','backCloud'])$(id).disabled=true;
      $('startError').hidden=true;
      try{
        const r=await fetch('/api/mode',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({mode,...choices})});
        if(!r.ok||!(await r.json()).ok)throw new Error('Could not save your choices.');
        if(desk.welcomeDone)desk.welcomeDone(mode);else window.close();
      }catch(e){
        saving=false;
        for(const id of ['continueCloud','backMode','tryDemo','startSetup','backCloud'])$(id).disabled=false;
        if(mode==='player'){alert('Could not save your choice. Please try again.');return;}
        $('startError').textContent='Could not save your choices. Please try again.';$('startError').hidden=false;
      }
    }
    const chooseStart=(firstUse)=>finish(selectedMode,{remoteAccess:remote.checked,automaticForwarding:forwarding.checked,firstUse});
    next.onclick=()=>{$('vCloud').hidden=true;$('vStart').hidden=false;$('tryDemo').focus();};
    $('tryDemo').onclick=()=>chooseStart('demo');
    $('startSetup').onclick=()=>chooseStart('setup');
    $('backCloud').onclick=()=>{$('vStart').hidden=true;$('vCloud').hidden=false;next.focus();};
    $('backMode').onclick=()=>{$('vCloud').hidden=true;$('vMode').hidden=false;document.querySelector('[data-mode='+selectedMode+']').focus();};
    for(const b of document.querySelectorAll('.mode')){
      b.onclick=()=>{
        if(saving||b.getAttribute('aria-disabled')==='true')return;
        selectedMode=b.dataset.mode;
        if(selectedMode==='player')return finish(selectedMode,{});
        $('vMode').hidden=true;$('vCloud').hidden=false;remote.focus();
      };
    }
    document.querySelector('[data-mode=both]').focus();
  }
})();
</script></body></html>`;

module.exports = { MODES, modeOf, PLAYER_READY, WELCOME_HTML, startsInDemo };
