'use strict';

// Approximate geocentric phase, in degrees east of the Sun. Leading periodic
// terms from Meeus, Astronomical Algorithms, ch. 25 and 47 (days from J2000).
const day = 86400000;
const sin = degrees => Math.sin(degrees * Math.PI / 180);
function phase(d) {
  const elongation = 297.8502 + 12.19074912 * d;
  const sun = 357.5291 + 0.98560028 * d;
  const moon = 134.9634 + 13.06499295 * d;
  const latitude = 93.2721 + 13.22935024 * d;
  const angle = elongation + 6.289 * sin(moon) + 1.274 * sin(2 * elongation - moon)
    + 0.658 * sin(2 * elongation) + 0.214 * sin(2 * moon) - 2.101 * sin(sun)
    - 0.114 * sin(2 * latitude) + 0.059 * sin(2 * elongation - 2 * moon)
    + 0.057 * sin(2 * elongation - sun - moon) - 0.020 * sin(2 * sun);
  return (angle % 360 + 360) % 360;
}

export function moonPhaseAt(ms) {
  const d = ms / day - 10957.5;
  const angle = phase(d);
  const names = ['New moon', 'Waxing crescent', 'First quarter', 'Waxing gibbous',
    'Full moon', 'Waning gibbous', 'Last quarter', 'Waning crescent'];
  // Use the mean angular speed to refine the next opposition, not a fixed calendar interval.
  let full = d + ((540 - angle) % 360) / 12.19075;
  for (let i = 0; i < 5; i++) full += (180 - phase(full)) / 12.19075;
  const cos = Math.cos(angle * Math.PI / 180);
  return {
    name: names[Math.round(angle / 45) % 8], waxing: angle < 180,
    fraction: (1 - cos) / 2, full: new Date((full + 10957.5) * day),
  };
}

if (typeof customElements !== 'undefined') {
  customElements.define('moon-tracker', class extends HTMLElement {
    connectedCallback() {
      this.update();
      this.timer = setInterval(() => this.update(), 5 * 60 * 1000);
    }
    disconnectedCallback() { clearInterval(this.timer); }

    update() {
      const { name, waxing, fraction, full } = moonPhaseAt(Date.now());
      const date = full.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      const terminator = 22 * (1 - 2 * fraction);
      this.innerHTML = `<svg viewBox="-25 -25 50 50" aria-hidden="true">
        <circle r="22" class="moon-shadow"/>
        <path transform="scale(${waxing ? 1 : -1} 1)" d="M0 -22 A22 22 0 0 1 0 22 A${Math.abs(terminator)} 22 0 0 ${terminator < 0 ? 1 : 0} 0 -22Z"/>
        <g class="moon-craters">
          <circle cx="9" cy="-8" r="5"/><circle cx="4" cy="-2" r="3"/><circle cx="-10" cy="-7" r="6"/>
          <circle cx="12" cy="4" r="2"/><circle cx="-4" cy="12" r="4"/><circle cx="2" cy="9" r="1.6"/>
        </g>
        <circle r="22" class="moon-outline"/>
      </svg>
      <span><strong>${name}</strong><span>${Math.round(fraction * 100)}% lit · Next full <time></time></span></span>`;
      const time = this.querySelector('time');
      time.dateTime = full.toISOString();
      time.textContent = date;
      time.title = 'Estimated full moon · ' + full.toLocaleString();
    }
  });
}
