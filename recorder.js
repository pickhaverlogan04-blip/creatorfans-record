// CreatorFans 页面内注入：hook AudioNode.connect / RTCPeerConnection track / srcObject 三路取音 + MediaRecorder 分片
(function () {
  if (window.__recInstalled) return;
  window.__recInstalled = true;

  var S = (window.__recState = {
    phase: 'init', tracks: 0, chunks: 0, startedAt: null, firstTrackAt: null,
    err: null, url: location.href, mode: null, ctxState: null, muted: null, taps: 0, retries: 0,
  });

  var recorder = null;
  var currentStream = null;
  var idx = 0;
  var started = false;
  var tapCtx = null;
  var tapDest = null;
  var tapNodes = [];
  var origConnect = null;

  function blobToBase64(blob, cb) {
    try {
      var fr = new FileReader();
      fr.onload = function () { var s = String(fr.result || ''); cb(s.indexOf(',') >= 0 ? s.split(',')[1] : s); };
      fr.onerror = function () { cb(''); };
      fr.readAsDataURL(blob);
    } catch (e) { cb(''); }
  }

  function startRec(stream, mode) {
    if (!stream || !stream.getAudioTracks || stream.getAudioTracks().length === 0) {
      S.err = 'stream has no audio track (' + mode + ')';
      return;
    }
    try {
      if (recorder && recorder.state !== 'inactive') { try { recorder.stop(); } catch (e) {} }
      var opts = { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 192000 };
      try { recorder = new MediaRecorder(stream, opts); } catch (e1) { recorder = new MediaRecorder(stream); }
      currentStream = stream;
      recorder.ondataavailable = function (ev) {
        if (!ev.data || ev.data.size === 0) return;
        idx++;
        S.chunks = idx;
        S.lastChunkAt = Date.now();
        var n = idx;
        blobToBase64(ev.data, function (x) {
          if (!x) return;
          try { if (window.__deliverChunk) window.__deliverChunk(x, n); } catch (e) { S.err = String(e); }
        });
      };
      recorder.onerror = function (e) { S.err = String((e && e.error) || e); };
      recorder.start(20000);
      S.phase = 'recording';
      S.mode = mode;
      S.entered = true;
      if (!S.startedAt) S.startedAt = Date.now();
      if (!S.firstTrackAt) S.firstTrackAt = Date.now();
    } catch (e) { S.err = 'startRec:' + (e && e.message ? e.message : e); }
  }

  function ensureTap(ctx, node) {
    try {
      if (tapCtx !== ctx) {
        tapCtx = ctx;
        tapDest = ctx.createMediaStreamDestination();
        S.ctxState = ctx.state;
        try { ctx.resume(); } catch (e) {}
      }
      if (node) { try { origConnect.call(node, tapDest); S.taps++; } catch (e) {} }
      if (!started && tapDest) { started = true; startRec(tapDest.stream, 'tap'); }
    } catch (e) { S.err = 'tap:' + (e && e.message ? e.message : e); }
  }

  try {
    var ACTX = window.AudioContext || window.webkitAudioContext;
    if (ACTX && window.AudioNode) {
      origConnect = AudioNode.prototype.connect;
      AudioNode.prototype.connect = function (dest) {
        var r = origConnect.apply(this, arguments);
        try {
          if (dest && this.context && dest === this.context.destination) {
            tapNodes.push(this);
            ensureTap(this.context, this);
          }
        } catch (e) {}
        return r;
      };
    }
  } catch (e) { S.err = 'hook:' + (e && e.message ? e.message : e); }

  window.__repairAudio = function () {
    var tried = [];
    S.repairCount = (S.repairCount || 0) + 1;
    try {
      if (tapCtx && tapNodes.length) {
        var d2 = tapCtx.createMediaStreamDestination();
        var ok = 0;
        for (var i = 0; i < tapNodes.length; i++) { try { origConnect.call(tapNodes[i], d2); ok++; } catch (e) {} }
        if (ok > 0) { tapDest = d2; tried.push('retap:' + ok); startRec(d2.stream, 'repair-retap'); }
      }
    } catch (e) { tried.push('retapErr:' + e.message); }
    try {
      var els = document.querySelectorAll('audio,video');
      var got = 0;
      for (var j = 0; j < els.length; j++) {
        try {
          var s = els[j].captureStream ? els[j].captureStream() : null;
          if (s && s.getAudioTracks().length) { fromTrack(s.getAudioTracks()[0]); got++; break; }
        } catch (e) {}
      }
      tried.push('media:' + got);
    } catch (e) { tried.push('mediaErr:' + e.message); }
    try { if (tapCtx) { try { tapCtx.resume(); } catch (e) {} } tried.push('ctx=' + (tapCtx ? tapCtx.state : 'none')); } catch (e) {}
    S.lastRepair = tried.join('|');
    return S.lastRepair;
  };

  function fromTrack(track) {
    if (!track) return;
    var tid = String((track && track.id) || '');
    if (S.trackHandled && S.curTrackId === tid) return;
    var switching = started && S.chunks > 0 && S.curTrackId && S.curTrackId !== tid;
    if (switching && (S.trackSwitch || 0) >= 6) return;
    S.trackHandled = true;
    S.curTrackId = tid;
    if (switching) { S.trackSwitch = (S.trackSwitch || 0) + 1; console.log('[rec] new audio track, switching to ' + tid); }
    try { if (track.muted) S.muted = true; } catch (e) {}
    try {
      var oldSink = document.getElementById('__rec_sink');
      if (oldSink) { try { oldSink.pause(); oldSink.srcObject = null; oldSink.remove(); } catch (e) {} }
      var ms0 = new MediaStream([track]);
      var el = document.createElement('audio');
      el.id = '__rec_sink';
      el.srcObject = ms0;
      el.autoplay = true;
      el.muted = false;
      el.volume = 1.0;
      el.style.display = 'none';
      (document.body || document.documentElement).appendChild(el);
      var p = el.play();
      if (p && p.catch) p.catch(function (e) { S.err = 'play:' + e.message; });
      var AC2 = window.AudioContext || window.webkitAudioContext;
      var ctx = new AC2();
      var src = ctx.createMediaStreamSource(ms0);
      var dest = ctx.createMediaStreamDestination();
      src.connect(dest);
      try { ctx.resume(); } catch (e) {}
      S.ctxState = ctx.state;
      S.sinkEl = true;
      started = true;
      startRec(dest.stream, 'track-ctx');
    } catch (e) { S.err = 'trackCtx:' + (e && e.message ? e.message : e); }
  }

  var seenTrackIds = {};
  var OrigPC = window.RTCPeerConnection;
  if (OrigPC) {
    var Wrapped = function (cfg, cons) {
      var pc = new OrigPC(cfg, cons);
      try {
        pc.addEventListener('track', function (e) {
          if (!e.track || e.track.kind !== 'audio') return;
          var tid = String(e.track.id || '');
          if (tid && seenTrackIds[tid]) return;
          if (tid) seenTrackIds[tid] = true;
          if (S.tracks > 8) return;
          S.tracks++;
          var tr = e.track;
          try {
            tr.addEventListener('ended', function () { S.trackEnded = (S.trackEnded || 0) + 1; S.trackHandled = false; });
            tr.addEventListener('mute', function () { S.trackMuted = (S.trackMuted || 0) + 1; });
            tr.addEventListener('unmute', function () { S.trackMuted = 0; });
          } catch (err) {}
          fromTrack(tr);
        });
      } catch (err) {}
      return pc;
    };
    Wrapped.prototype = OrigPC.prototype;
    try { Object.setPrototypeOf(Wrapped, OrigPC); } catch (e) {}
    window.RTCPeerConnection = Wrapped;
  }

  try {
    var desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'srcObject');
    if (desc && desc.set) {
      Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
        get: desc.get,
        set: function (v) {
          desc.set.call(this, v);
          try { if (v && v.getAudioTracks && v.getAudioTracks().length) fromTrack(v.getAudioTracks()[0]); } catch (e) {}
        },
      });
    }
  } catch (e) {}

  window.__stopRec = function () {
    try { if (recorder && recorder.state !== 'inactive') recorder.stop(); } catch (e) {}
    S.phase = 'stopped';
  };

  // 自动点掉年龄/条款弹窗、入场按钮（点错也无害：只点白名单文案）
  (function autoEnter() {
    var tries = 0;
    var lastSoundClick = 0;
    var timer = setInterval(function () {
      tries++;
      try {
        if (S.entered) { S.enterState = 'in-room'; clearInterval(timer); return; }
        if (tries > 240) { S.enterState = 'timeout'; clearInterval(timer); return; }
        // ① 声音门：页面会提示「タップして音を出す」，不点就不出声音（实测踩坑）
        if (Date.now() - lastSoundClick > 3000) {
          var all = document.querySelectorAll('button, [role=button], div, span, a');
          for (var k = 0; k < all.length; k++) {
            var el = all[k];
            var txt = (el.textContent || '').trim();
            if (!txt || txt.length > 24) continue;
            if (/^(タップして音を出す|タップして音声を出す|タップして音声を有効にする|音を出す|音声を有効にする|ミュート解除|タップして再生|音声OFF|音声をONにする)$/.test(txt)) {
              if (el.children.length === 0 || el.tagName === 'BUTTON' || el.getAttribute('role') === 'button') {
                el.click();
                S.soundClicks = (S.soundClicks || 0) + 1;
                S.lastSoundClick = txt;
                S.lastSoundClickAt = Date.now();
                lastSoundClick = Date.now();
                break;
              }
            }
          }
        }
        // ② 年龄/条款弹窗、入场按钮
        var btns = document.querySelectorAll('button, a[role=button]');
        for (var i = 0; i < btns.length; i++) {
          var t = (btns[i].innerText || '').trim();
          if (!t || t.length > 40) continue;
          if (/^(同意して(続ける|進む|入る)|同意する|18歳以上(です)?|.*18歳以上です.*|年齢確認|はい|参加する|入室する|視聴する|視聴を開始する|再生する|OK)$/.test(t)) {
            btns[i].click();
            S.lastEnterClick = t;
            S.enterAtMs = Date.now();
            break;
          }
        }
      } catch (e) { S.err = 'enter:' + e.message; }
    }, 1000);
  })();

  // 兜底：已入场但没有音轨时，从页面 audio/video 抓音轨
  setInterval(function () {
    if (started && S.chunks > 0) return;
    var els = document.querySelectorAll('audio,video');
    for (var i = 0; i < els.length; i++) {
      try {
        var s = els[i].captureStream ? els[i].captureStream() : null;
        if (s && s.getAudioTracks().length > 0) { fromTrack(s.getAudioTracks()[0]); return; }
      } catch (e) {}
    }
  }, 5000);
})();
