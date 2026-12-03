// Calls Swan had until 0.7.0. ask() took their place: the question is in "Waiting for you", with its answer in the code.
export const GONE = 'suggest() and decisions() are gone. Ask instead: const a = await ask("Close PROJ-1432?", { options: ["Close", "No"], timeout: "4h" }); a is null when nobody answers in time.';
export const GONE_CALL = /\b(suggest|decisions)\s*\(/;
