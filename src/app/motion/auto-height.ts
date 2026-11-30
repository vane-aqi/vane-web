import { DestroyRef, Directive, ElementRef, afterNextRender, inject } from '@angular/core';
import { gsap, prefersReducedMotion } from './gsap';

/**
 * Glides to a new height when its content grows or shrinks (a sentence that
 * wraps onto another line, a placeholder replaced by text), so whatever sits
 * below moves smoothly instead of jumping. Resizing the window doesn't animate.
 *
 *   <div appAutoHeight><h2>{{ answer() }}</h2></div>
 *
 * It watches its first child, so wrap the changing content in one element.
 */
@Directive({ selector: '[appAutoHeight]' })
export class AutoHeight {
  constructor() {
    const el = inject(ElementRef<HTMLElement>).nativeElement as HTMLElement;
    const destroyRef = inject(DestroyRef);

    afterNextRender(() => {
      const inner = el.firstElementChild as HTMLElement | null;
      if (!inner || typeof ResizeObserver === 'undefined') return;
      let height = inner.offsetHeight;
      let width = inner.offsetWidth;
      let tween: gsap.core.Tween | undefined;

      let frame = 0;
      // Measured on the next frame, so resizing here never re-enters the observer.
      const ro = new ResizeObserver(() => {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(update);
      });
      const update = () => {
        const next = inner.offsetHeight;
        const nextWidth = inner.offsetWidth;
        const resized = nextWidth !== width;
        width = nextWidth;
        if (Math.abs(next - height) < 1) return;
        // Start from where it is now, even mid-animation.
        const from = tween?.isActive() ? el.getBoundingClientRect().height : height;
        height = next;
        tween?.kill();
        if (resized || prefersReducedMotion()) {
          el.style.removeProperty('height');
          el.style.removeProperty('overflow');
          return;
        }
        tween = gsap.fromTo(
          el,
          { height: from, overflow: 'hidden' },
          { height: next, duration: 0.4, ease: 'power2.out', clearProps: 'height,overflow' },
        );
      };
      ro.observe(inner);
      destroyRef.onDestroy(() => {
        ro.disconnect();
        cancelAnimationFrame(frame);
        tween?.kill();
      });
    });
  }
}
