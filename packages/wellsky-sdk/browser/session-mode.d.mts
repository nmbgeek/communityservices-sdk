import type {Page} from 'playwright-core';
import type {UiConnection} from './connection.mjs';

export type SessionModeErrorCode =
  | 'SHADOW_MODE_UNAVAILABLE'
  | 'ENTER_DATA_AS_UNAVAILABLE'
  | 'USER_NOT_FOUND'
  | 'PROVIDER_NOT_FOUND'
  | 'MODE_TRANSITION_FAILED'
  | 'DIALOG_OPEN'
  | 'INVALID_INPUT';

export class SessionModeError extends Error {
  readonly code: SessionModeErrorCode;
  constructor(code: SessionModeErrorCode, message: string, options?: ErrorOptions);
}

export interface SessionModeSnapshot {
  accessLevel: string | null;
  shadowModeAvailable: boolean;
  shadowedUser: string | null;
  enterDataAsAvailable: boolean;
  enterDataAsProvider: string | null;
}

export type ShadowUserTarget = {username: string} | {userId: number};
export type EnterDataAsTarget = {providerId: number} | {providerName: string};

export interface ShadowUserResult {
  outcome: 'switched' | 'already-active';
  userId: number | null;
  username: string;
  mode: SessionModeSnapshot;
}

export interface EnterDataAsResult {
  outcome: 'switched' | 'already-active';
  providerId: number | null;
  providerName: string;
  mode: SessionModeSnapshot;
}

export interface ClearModeResult {
  outcome: 'cleared' | 'already-clear';
  mode: SessionModeSnapshot;
}

export interface SessionModeContextOptions {
  shadow?: ShadowUserTarget;
  enterDataAs?: EnterDataAsTarget;
}

export interface SessionMode {
  readonly connection: UiConnection;
  inspect(): Promise<SessionModeSnapshot>;
  shadowUser(target: ShadowUserTarget): Promise<ShadowUserResult>;
  clearShadowMode(): Promise<ClearModeResult>;
  enterDataAs(target: EnterDataAsTarget): Promise<EnterDataAsResult>;
  clearEnterDataAs(): Promise<ClearModeResult>;
  /** Apply Shadow Mode and/or Enter Data As for the duration of work(), then restore previous mode. */
  withContext<T>(options: SessionModeContextOptions, work: (mode: SessionModeSnapshot) => Promise<T>): Promise<T>;
}

export type SessionModeTransport = 'ui' | 'rpc';

export function createSessionMode(options: {page: Page; transport?: SessionModeTransport}): SessionMode;
