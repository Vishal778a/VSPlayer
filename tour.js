// Optional quick guide opened only when tapping "?" in the top bar (never auto-pops).
(function () {
  const slides = [
    { art: '💞', title: 'VS Player · Vishal & Shristi',
      text: 'Your private space to watch movies, series, music, and YouTube together in sync. Pause on one phone, and it pauses on both.' },
    { art: '🔗', title: 'One tap to connect',
      text: 'Choose <b>Vishal</b> or <b>Shristi</b>, tap <b>Create our room</b>, and send the link on WhatsApp. Tap the link on the other phone and you’re in.' },
    { art: '🎬', title: 'Watch or listen together',
      list: [
        ['▶', 'YouTube', 'Pick or paste any video — both screens stay in sync.'],
        ['🎬', 'Video', 'Each picks your own copy of a movie or series folder.'],
        ['🎵', 'Music', 'Spinning vinyl & floating hearts on both phones.'],
        ['🌐', 'Links', 'Play direct links, Vimeo, or share a browser tab live.'],
        ['📹', 'Cam & Voice', 'Tap Cam or Mic while connected to see & talk during movies.'],
      ] },
  ];

  const css = `
  #tour { position:fixed; inset:0; z-index:100; display:flex; align-items:center; justify-content:center; padding:16px;
    background:var(--scrim, rgba(16,10,16,.55)); backdrop-filter:blur(8px); -webkit-backdrop-filter:blur(8px); animation:tourFade .2s ease-out; }
  @keyframes tourFade { from { opacity:0; } }
  #tour .t-card { position:relative; width:100%; max-width:400px; background:var(--card-solid, #18131d); color:var(--fg); border:1px solid var(--line2);
    border-radius:24px; padding:24px 20px 18px; box-shadow:0 24px 56px rgba(0,0,0,.35); text-align:center; touch-action:pan-y; }
  #tour .t-skip { position:absolute; top:10px; right:10px; background:transparent; color:var(--muted); box-shadow:none; min-height:0; padding:8px 12px; font-size:.9rem; font-weight:600; }
  #tour .t-art { width:84px; height:84px; margin:8px auto 14px; border-radius:26px; background:var(--grad); display:grid; place-items:center; font-size:2.6rem;
    box-shadow:0 10px 28px var(--glow, rgba(225,29,72,.28)); animation:tourPop .28s ease-out; }
  @keyframes tourPop { from { transform:scale(.88); opacity:0; } }
  #tour h2 { margin:0 0 8px; font-size:1.3rem; line-height:1.2; letter-spacing:-.01em; }
  #tour .t-text { color:var(--muted); margin:0; line-height:1.55; font-size:.96rem; min-height:4.2em; }
  #tour .t-text b { color:var(--fg); }
  #tour .t-list { list-style:none; margin:0; padding:0; text-align:left; display:grid; gap:8px; }
  #tour .t-list li { display:flex; gap:10px; align-items:center; background:var(--soft, rgba(255,255,255,.05)); border:1px solid var(--line); border-radius:14px; padding:8px 12px; }
  #tour .t-list .i { font-size:1.25rem; width:26px; text-align:center; flex:none; }
  #tour .t-list b { display:block; font-size:.92rem; }
  #tour .t-list span { color:var(--muted); font-size:.82rem; }
  #tour .t-dots { display:flex; gap:6px; justify-content:center; margin:16px 0 14px; }
  #tour .t-dots i { width:8px; height:8px; border-radius:4px; background:var(--line2); transition:width .2s, background .2s; }
  #tour .t-dots i.on { width:22px; background:var(--accent); }
  #tour .t-nav { display:flex; gap:8px; }
  #tour .t-nav button { flex:1; }
  #tour .t-nav .t-back { flex:0 0 auto; }
  #tour button:focus, #tour .t-card:focus { outline:none; }
  #tour button:focus-visible { outline:2px solid var(--accent); outline-offset:2px; }`;

  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  let i = 0, root = null;

  function render() {
    const s = slides[i], last = i === slides.length - 1;
    root.querySelector('.t-body').innerHTML =
      `<div class="t-art" aria-hidden="true">${s.art}</div><h2 id="tourTitle">${s.title}</h2>` +
      (s.list ? `<ul class="t-list">${s.list.map(([ic, n, d]) => `<li><span class="i">${ic}</span><div><b>${n}</b><span>${d}</span></div></li>`).join('')}</ul>`
              : `<p class="t-text">${s.text}</p>`);
    root.querySelector('.t-dots').innerHTML = slides.map((_, k) => `<i class="${k === i ? 'on' : ''}"></i>`).join('');
    root.querySelector('.t-back').classList.toggle('hidden', i === 0);
    root.querySelector('.t-next').textContent = last ? 'Got it ♥' : 'Next';
    root.querySelector('.t-skip').classList.toggle('hidden', last);
  }
  const go = d => { const n = i + d; if (n < 0) return; if (n >= slides.length) return close(); i = n; render(); };

  function close() {
    if (!root) return;
    document.removeEventListener('keydown', onKey);
    root.remove(); root = null;
  }
  function onKey(e) {
    if (e.key === 'Escape') close();
    else if (e.key === 'ArrowRight') go(1);
    else if (e.key === 'ArrowLeft') go(-1);
  }

  function open() {
    if (root) return;
    i = 0;
    root = document.createElement('div');
    root.id = 'tour';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'true');
    root.setAttribute('aria-labelledby', 'tourTitle');
    root.innerHTML = `<div class="t-card">
        <button class="t-skip" type="button">Close</button>
        <div class="t-body"></div>
        <div class="t-dots" aria-hidden="true"></div>
        <div class="t-nav"><button class="ghost t-back" type="button">Back</button><button class="t-next" type="button">Next</button></div>
      </div>`;
    root.querySelector('.t-skip').onclick = close;
    root.querySelector('.t-back').onclick = () => go(-1);
    root.querySelector('.t-next').onclick = () => go(1);
    root.addEventListener('click', e => { if (e.target === root) close(); });
    let x0 = null;
    const card = root.querySelector('.t-card');
    card.addEventListener('touchstart', e => { x0 = e.touches[0].clientX; }, { passive: true });
    card.addEventListener('touchend', e => { if (x0 === null) return; const dx = e.changedTouches[0].clientX - x0; x0 = null; if (Math.abs(dx) > 50) go(dx < 0 ? 1 : -1); });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(root);
    render();
    card.setAttribute('tabindex', '-1'); card.focus({ preventScroll: true });
  }

  function wireHelpButton() {
    const b = document.getElementById('tourHelp');
    if (b) b.onclick = open;
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wireHelpButton); else wireHelpButton();
  window.CVPTour = { open };
})();
