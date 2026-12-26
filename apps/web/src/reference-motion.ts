// Liquid Glass dialog spring (omega 16, zeta .6) and its short closing ease.
export const paneSpring = { type: "spring", stiffness: 256, damping: 19.2, mass: 1 } as const;
export const paneExit = { duration: .15, ease: [.23, 1, .32, 1] } as const;

// Timings adapted from the supplied admin console's motion.ts.
export const referenceMotion = { press: .14, release: .46, hover: .34, leave: .42, pageIn: .32, pageOut: .085, overlayIn: .26, overlayOut: .14, morph: .72, follow: .32 } as const;
// The reference graph integrates a critically damped spring: c = 2 * sqrt(k).
export const referenceSpring = { type: "spring", stiffness: 70, damping: 2 * Math.sqrt(70), mass: 1 } as const;
