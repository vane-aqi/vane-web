import { DestroyRef, Directive, ElementRef, afterRenderEffect, inject, input } from '@angular/core';
import { gsap, prefersReducedMotion } from './gsap';

/**
 * When the text an element shows changes, it fades and rises into the new words,
 * instead of snapping. The first value is left alone (appReveal handles entrances).
 *
 *   <h2 [appSwap]="answer()">{{ answer() }}</h2>
 */
@Directive({ selector: '[appSwap]' })
export class Swap {
  /** The value to watch; any change plays the swap. */
  readonly appSwap = input<unknown>();

  constructor() {
    const el = inject(ElementRef<HTMLElement>).nativeElement as HTMLElement;
    let last: unknown = undefined;
    let first = true;
    let tween: gsap.core.Tween | undefined;

    afterRenderEffect(() => {
      const value = this.appSwap();
      if (first || value === last) {
        first = !value && first;
        last = value;
        return;
      }
      last = value;
      if (prefersReducedMotion()) return;
      tween?.kill();
      tween = gsap.fromTo(
        el,
        { opacity: 0, y: 8 },
        { opacity: 1, y: 0, duration: 0.45, ease: 'power3.out', clearProps: 'opacity,transform' },
      );
    });
    inject(DestroyRef).onDestroy(() => tween?.kill());
  }
}
