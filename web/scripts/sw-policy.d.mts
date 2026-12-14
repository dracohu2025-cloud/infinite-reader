export interface ViteManifestEntry {
  file: string
  src?: string
  isEntry?: boolean
  isDynamicEntry?: boolean
  imports?: string[]
  dynamicImports?: string[]
  css?: string[]
  assets?: string[]
}

export type ViteManifest = Record<string, ViteManifestEntry>

export type SwRouteKind = 'ignore' | 'reader-nav' | 'landing-nav' | 'immutable-asset' | 'manifest' | 'static-asset'

export function selectPrecacheUrls(manifest: ViteManifest): string[]
export function classifySwRequest(url: URL, isNavigate: boolean): SwRouteKind
