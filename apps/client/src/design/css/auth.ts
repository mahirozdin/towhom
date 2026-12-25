// SPDX-License-Identifier: AGPL-3.0-only
// Sign-in, the lock screen, onboarding and the consent page: in the entry, before a session exists (P22.06).
// The frame around onboarding and the screen of an app that is opening (P22.02); their rest is P22.06.
export const authCss = `
.shell-opening { display: grid; place-content: center; justify-items: center; gap: 1rem; min-block-size: 100dvh; padding: 1.5rem; text-align: center; }
.onboarding-screen { block-size: 100dvh; overflow: auto; padding: 0 1.5rem 1.5rem; }
.screen-head { display: flex; align-items: center; gap: 0.5rem; min-block-size: 3.75rem; }
`;
