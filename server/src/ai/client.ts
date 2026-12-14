import Anthropic from '@anthropic-ai/sdk';
import { config } from '../config.js';

/** Statut HTTP de chaque réponse de l'API Anthropic (0 : injoignable), pour le moniteur (§ 53). */
let observer: ((status: number) => void) | null = null;

export function setAnthropicObserver(fn: ((status: number) => void) | null): void {
  observer = fn;
}

/**
 * Client Anthropic de l'application : workspace éventuel, et chaque réponse signalée au moniteur
 * de l'IA, qui sait ainsi qu'une génération vient de réussir (la sonde payante est sautée) ou
 * qu'une clé vient d'être refusée (la sonde passe tout de suite).
 */
export function anthropicClient(apiKey: string, { observe = true } = {}): Anthropic {
  const workspace = config.anthropicWorkspaceId;
  return new Anthropic({
    apiKey,
    defaultHeaders: workspace ? { 'anthropic-workspace-id': workspace } : undefined,
    fetch: observe
      ? async (input, init) => {
          try {
            const res = await fetch(input, init);
            observer?.(res.status);
            return res;
          } catch (e) {
            observer?.(0);
            throw e;
          }
        }
      : undefined,
  });
}
