// Fixture: a worker reached only through new URL('./worker.ts', import.meta.url).
declare const someOtherBase: string;
export const workerUrl = new URL('./worker.ts', import.meta.url);
// Not followed: a relative string resolved against a base other than import.meta.url.
export const otherUrl = new URL('./otherBase.ts', someOtherBase);
