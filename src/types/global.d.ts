declare module '*.html' {
  const content: string;
  export default content;
}

/** 构建期内联的 iframe 资源（见 esbuild.config.mjs 的 inlineAssetsPlugin） */
declare module 'rfo:assets' {
  export const resetCss: string;
  export const revealCss: string;
  export const highlightCss: string;
  export const pluginCss: string;
  export const bundleJs: string;
}

/** 构建时间戳，由 esbuild 注入（见 esbuild.config.mjs） */
declare const __BUILD_STAMP__: string;

/** Obsidian 桌面端自带的 electron（没装它的类型，只声明 Finder 用到的那一点） */
declare module 'electron' {
  export const shell: {
    /** 交给系统默认程序打开；失败时返回错误信息，成功返回空串 */
    openPath(path: string): Promise<string>;
  };
}
