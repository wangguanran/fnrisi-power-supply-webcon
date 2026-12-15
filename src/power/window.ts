import { q } from '../ui/dom';
import type { PowerPoint } from './stats';

type CustomWindow = { duration: number; unit: 's' | 'min' };
/** Presets are in seconds (zero means the whole capture). Retain custom input units. */
export type PowerWindow = number | CustomWindow;

export function windowSeconds(choice: PowerWindow): number {
  return typeof choice === 'number' ? choice : choice.duration * (choice.unit === 'min' ? 60 : 1);
}

export function validDuration(seconds: number): boolean {
  return seconds >= 0.001 && seconds * 1000 <= Number.MAX_SAFE_INTEGER;
}

export function windowLabel(choice: PowerWindow): string {
  if (choice === 0) return '全程';
  const { duration, unit } = typeof choice === 'number'
    ? choice % 60 === 0 ? { duration: choice / 60, unit: 'min' } : { duration: choice, unit: 's' }
    : choice;
  return '最近 ' + duration + (unit === 'min' ? ' 分钟' : ' 秒');
}

/** First index at or after time, clamped to the last available measurement. */
export function indexAtOrAfter(list: readonly PowerPoint[], time: number) {
  let low = 0, high = list.length - 1;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (list[mid].t < time) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** For non-empty, time-ordered measurements. */
export function nearestPoint(list: readonly PowerPoint[], time: number) {
  const low = indexAtOrAfter(list, time);
  return low && time - list[low - 1].t < list[low].t - time ? list[low - 1] : list[low];
}

/** Anchor to the latest measurement, including for paused sessions and replay. */
export function windowRange(points: readonly PowerPoint[], choice: PowerWindow): [number, number] | null {
  const seconds = windowSeconds(choice);
  if (points.length < 2 || !validDuration(seconds)) return null;
  const end = points[points.length - 1].t;
  let start = Math.max(points[0].t, end - seconds);
  // Avoid dropping an exact boundary sample due to floating-point subtraction.
  const near = nearestPoint(points, start).t;
  if (near < end && Math.abs(near - start) <= 2 * Number.EPSILON * end) start = near;
  return start < end ? [start, end] : null;
}

// Build inputs once. Incoming measurements must never replace an in-progress edit.
export function mountWindowEditor(form: HTMLFormElement, apply: (next: CustomWindow) => void, cancel?: () => void) {
  form.noValidate = true;
  form.innerHTML = `<label>最近 <input name="duration" aria-label="自定义时长" type="number" inputmode="decimal" min="0" step="any" required></label>
    <select name="unit" aria-label="时长单位"><option value="s">秒</option><option value="min">分钟</option></select>
    <button type="submit" class="primary">应用</button><button type="button">取消</button><span role="alert"></span>`;
  const input = q('[name=duration]', form) as HTMLInputElement;
  const unit = q('[name=unit]', form) as HTMLSelectElement;
  const error = q('[role=alert]', form);
  const dismiss = () => { form.hidden = true; cancel?.(); };
  q('button[type=button]', form).onclick = dismiss;
  form.onkeydown = e => { if (e.key === 'Escape') dismiss(); };
  form.oninput = () => { error.textContent = ''; };
  form.onsubmit = e => {
    e.preventDefault();
    const next: CustomWindow = { duration: input.valueAsNumber, unit: unit.value === 'min' ? 'min' : 's' };
    if (!validDuration(windowSeconds(next))) {
      error.textContent = '请输入有效时长，至少 0.001 秒。';
      input.focus();
      return;
    }
    form.hidden = true;
    apply(next);
  };
  return (choice: PowerWindow | null) => {
    const current = choice && typeof choice === 'object' ? choice : { duration: 15, unit: 'min' };
    error.textContent = '';
    input.value = String(current.duration);
    unit.value = current.unit;
    form.hidden = false;
    input.focus();
    input.select();
  };
}
