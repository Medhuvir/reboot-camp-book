// Shared ebook/newsletter signup: modal open/close, native form submit via
// /api/subscribe (netlify/functions/subscribe.js), and the in-modal
// "ebook sent" confirmation. Used by every page with #ebook-modal or a
// .signup-form.
//
// CAPTCHA: if the server has Cloudflare Turnstile keys set, GET /api/subscribe
// returns the public site key and every form gets a Turnstile widget above
// its submit button. The server refuses signups without a valid token.
(function() {
  // ---- Turnstile CAPTCHA -------------------------------------------------
  var captcha = { siteKey: null, ready: null, widgets: [] };

  function loadTurnstile() {
    if (captcha.ready) return captcha.ready;
    captcha.ready = fetch('/api/subscribe', { method: 'GET' })
      .then(function(r) { return r.ok ? r.json() : {}; })
      .catch(function() { return {}; })
      .then(function(cfg) {
        captcha.siteKey = cfg.turnstileSiteKey || null;
        if (!captcha.siteKey) return false;
        return new Promise(function(resolve) {
          window.__rcTurnstileLoaded = function() { resolve(true); };
          var s = document.createElement('script');
          s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=__rcTurnstileLoaded';
          s.async = true;
          s.defer = true;
          s.onerror = function() { resolve(false); };
          document.head.appendChild(s);
        });
      });
    return captcha.ready;
  }

  // Renders the widget into a form once it is visible (the modal's form
  // waits until the modal opens: Turnstile can't render inside display:none).
  function ensureWidget(form) {
    return loadTurnstile().then(function(ok) {
      if (!ok || !window.turnstile || form._captcha) return;
      if (!form.offsetParent) return;
      var box = document.createElement('div');
      box.className = 'signup-captcha';
      var submit = form.querySelector('.signup-submit');
      form.insertBefore(box, submit);
      var entry = { token: '', waiters: [] };
      entry.id = window.turnstile.render(box, {
        sitekey: captcha.siteKey,
        theme: form.closest('.ebook-modal') ? 'light' : 'dark',
        size: 'flexible',
        callback: function(token) {
          entry.token = token;
          entry.waiters.splice(0).forEach(function(fn) { fn(token); });
        },
        'expired-callback': function() { entry.token = ''; },
        'error-callback': function() { entry.token = ''; }
      });
      form._captcha = entry;
    });
  }

  // Resolves with a token, '' if the CAPTCHA is off, or rejects if the
  // visitor hasn't passed the check within 15s.
  function getToken(form) {
    return ensureWidget(form).then(function() {
      var entry = form._captcha;
      if (!entry) return captcha.siteKey ? Promise.reject(new Error('captcha')) : '';
      if (entry.token) return entry.token;
      return new Promise(function(resolve, reject) {
        entry.waiters.push(resolve);
        setTimeout(function() { reject(new Error('captcha')); }, 15000);
      });
    });
  }

  function resetWidget(form) {
    var entry = form._captcha;
    if (entry && window.turnstile) {
      entry.token = '';
      window.turnstile.reset(entry.id);
    }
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
    var modalForm = modal.querySelector('.signup-form');
    if (view === 'form' && modalForm) ensureWidget(modalForm);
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
    ensureWidget(form);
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

      getToken(form)
        .catch(function() {
          throw new Error('Please complete the verification check above the button.');
        })
        .then(function(token) {
          return fetch('/api/subscribe', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              first_name: form.elements.first_name.value,
              last_name: form.elements.last_name.value,
              email: email,
              company: form.elements.company.value,
              page: window.location.href,
              turnstile_token: token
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
          // Tokens are single-use: get a fresh one for any retry.
          resetWidget(form);
          submit.disabled = false;
          submit.textContent = submitLabel;
        });
    });
  });
})();
