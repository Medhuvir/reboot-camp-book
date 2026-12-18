// Shared ebook/newsletter signup: modal open/close, native form submit via
// /api/subscribe (netlify/functions/subscribe.js), and the in-modal
// "ebook sent" confirmation. Used by every page with #ebook-modal or a
// .signup-form.
//
// Spam check (no CAPTCHA to click): GET /api/subscribe hands out a signed
// ALTCHA proof-of-work challenge, solved here in the background (well under a second on desktop) as soon as
// the page is idle, and the answer goes along with the signup. The server
// refuses signups without a valid answer, or sent within 3s of the
// challenge being issued. See netlify/functions/subscribe.js.
(function() {
  // ---- Invisible proof of work -------------------------------------------
  var MIN_MS = 3000;     // matches MIN_SECONDS in subscribe.js
  var pow = null;        // Promise<{payload, issuedMs, expiresMs} | null>

  function toHex(buf) {
    var bytes = new Uint8Array(buf), out = '';
    for (var i = 0; i < bytes.length; i++) out += ('0' + bytes[i].toString(16)).slice(-2);
    return out;
  }

  async function solve(ch) {
    var enc = new TextEncoder();
    var started = Date.now();
    for (var n = 0; n <= ch.maxnumber; n++) {
      var h = await crypto.subtle.digest('SHA-256', enc.encode(ch.salt + n));
      if (toHex(h) !== ch.challenge) continue;
      var params = new URLSearchParams(ch.salt.split('?')[1] || '');
      return {
        payload: btoa(JSON.stringify({
          algorithm: ch.algorithm, challenge: ch.challenge, number: n,
          salt: ch.salt, signature: ch.signature, took: Date.now() - started
        })),
        issuedMs: Number(params.get('issued')) * 1000,
        expiresMs: Number(params.get('expires')) * 1000
      };
    }
    return null;
  }

  // Fetches and solves a fresh challenge. Resolves null if the check is off
  // on the server, or this browser can't run it (the server then decides).
  function startProof() {
    pow = fetch('/api/subscribe', { method: 'GET', cache: 'no-store' })
      .then(function(r) { return r.ok ? r.json() : {}; })
      .then(function(cfg) {
        if (!cfg.altcha || !window.crypto || !crypto.subtle) return null;
        return solve(cfg.altcha);
      })
      .catch(function() { return null; });
    return pow;
  }

  // The answer to send with a signup ('' if none). Refreshes an expired
  // challenge, and waits out the server's minimum delay if the visitor is
  // faster than it (e.g. browser autofill straight after page load).
  function getProof() {
    return (pow || startProof()).then(function(p) {
      if (p && p.expiresMs - Date.now() < 60000) return startProof().then(getProof);
      if (!p) return '';
      var wait = p.issuedMs + MIN_MS + 250 - Date.now();
      return new Promise(function(resolve) {
        setTimeout(function() { resolve(p.payload); }, Math.max(0, wait));
      });
    });
  }

  if (document.querySelector('.signup-form')) {
    var kick = function() { if (!pow) startProof(); };
    if ('requestIdleCallback' in window) requestIdleCallback(kick, { timeout: 2000 });
    else setTimeout(kick, 500);
  }
  // ------------------------------------------------------------------------

  var modal = document.getElementById('ebook-modal');
  var closeBtn = document.getElementById('ebook-modal-close');
  var backdrop = document.getElementById('ebook-modal-backdrop');
  var lastFocus = null;

  function views() {
    return modal ? modal.querySelectorAll('.ebook-modal-view') : [];
  }

  function setView(name) {
    if (!modal) return;
    Array.prototype.forEach.call(views(), function(v) {
      v.hidden = v.getAttribute('data-view') !== name;
    });
    modal.setAttribute('aria-labelledby', name === 'success' ? 'ebook-modal-success-title' : 'ebook-modal-title');
  }

  function openModal(view) {
    if (!modal) return;
    view = view || 'form';
    if (!modal.classList.contains('is-open')) lastFocus = document.activeElement;
    setView(view);
    modal.classList.add('is-open');
    modal.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
    var target = view === 'success'
      ? document.getElementById('ebook-modal-success-title')
      : modal.querySelector('.signup-input');
    if (target) target.focus();
  }

  function closeModal() {
    if (!modal) return;
    modal.classList.remove('is-open');
    modal.setAttribute('aria-hidden', 'true');
    document.body.style.overflow = '';
    setView('form');
    if (lastFocus && lastFocus.focus) lastFocus.focus();
  }

  if (modal) {
    document.querySelectorAll('.ebook-signup-trigger').forEach(function(el) {
      el.addEventListener('click', function() { openModal('form'); });
    });
    if (closeBtn) closeBtn.addEventListener('click', closeModal);
    modal.querySelectorAll('[data-modal-close]').forEach(function(el) {
      el.addEventListener('click', closeModal);
    });
    if (backdrop) backdrop.addEventListener('click', closeModal);
    document.addEventListener('keydown', function(e) {
      if (e.key === 'Escape' && modal.classList.contains('is-open')) closeModal();
    });
  }

  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  document.querySelectorAll('.signup-form').forEach(function(form) {
    var submit = form.querySelector('.signup-submit');
    var error = form.querySelector('.signup-error');
    var submitLabel = submit ? submit.textContent : '';

    function showError(msg) {
      if (!error) return;
      error.textContent = msg;
      error.hidden = !msg;
    }

    form.addEventListener('submit', function(e) {
      e.preventDefault();
      var email = form.elements.email.value.trim();
      if (!EMAIL_RE.test(email)) {
        showError('Please enter a valid email address.');
        form.elements.email.focus();
        return;
      }
      showError('');
      submit.disabled = true;
      submit.textContent = 'Sending…';

      getProof()
        .then(function(proof) {
          return fetch('/api/subscribe', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              first_name: form.elements.first_name.value,
              last_name: form.elements.last_name.value,
              email: email,
              company: form.elements.company.value,
              page: window.location.href,
              altcha: proof
            })
          });
        })
        .then(function(res) {
          return res.json().catch(function() { return {}; }).then(function(body) {
            if (!res.ok) throw new Error(body.error || 'Something went wrong. Please try again in a moment.');
          });
        })
        .then(function() {
          form.reset();
          openModal('success');
        })
        .catch(function(err) {
          // TypeError = network failure (fetch rejected); anything else carries the server's message
          showError(err instanceof TypeError || !err.message ? 'Something went wrong. Please try again in a moment.' : err.message);
        })
        .then(function() {
          // Fresh challenge for the next signup or retry.
          startProof();
          submit.disabled = false;
          submit.textContent = submitLabel;
        });
    });
  });
})();
