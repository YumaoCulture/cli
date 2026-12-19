import pkg from '../package.json' with { type: 'json' }

declare const __YUMAO_VERSION__: string | undefined

export const CLI_VERSION: string =
  typeof __YUMAO_VERSION__ === 'string' && __YUMAO_VERSION__ !== ''
    ? __YUMAO_VERSION__
    : pkg.version
