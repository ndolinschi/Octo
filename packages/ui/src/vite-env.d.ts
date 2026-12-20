/** Vite (and compatible hosts) set these at build time; declared here so `@octo/ui` lint does not depend on Vite. */
interface ImportMetaEnv {
  readonly DEV: boolean;
  readonly PROD: boolean;
  readonly MODE: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
