// CLOUD-AUTH: the 6-digit code on the two-step page (/login/mfa) as six boxes. Loaded with script-src 'self'.
// The one real <input> stays (paste, iOS/Android one-time-code autofill, password managers); it is laid transparently
// over the boxes and this script copies its digits into them. Without this script the page shows the plain field.
(function () {
  'use strict';
  var fields = document.querySelectorAll('.otp');
  if (!fields.length) return;
  document.documentElement.classList.add('js');
  Array.prototype.forEach.call(fields, function (wrap) {
    var input = wrap.querySelector('input');
    var boxes = wrap.querySelectorAll('.otp-boxes span');
    if (!input || boxes.length !== 6) return;
    // maxlength stays 7: "123 456" pasted from an app fits; paint() keeps the six digits
    function paint() {
      var v = input.value.replace(/\D/g, '').slice(0, 6);
      if (v !== input.value) input.value = v;
      for (var i = 0; i < 6; i++) {
        boxes[i].textContent = v.charAt(i);
        boxes[i].className = i === Math.min(v.length, 5) ? 'on' : '';
      }
    }
    input.addEventListener('input', paint);
    input.addEventListener('focus', function () { wrap.classList.add('focus'); input.setSelectionRange(input.value.length, input.value.length); });
    input.addEventListener('blur', function () { wrap.classList.remove('focus'); });
    paint();
    if (document.activeElement === input) wrap.classList.add('focus');
  });
})();
