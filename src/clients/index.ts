import { forum } from './outpost-forum.ts';
import { wiki } from './outpost-wiki.ts';

/** A project that people sign in to. How to add one: README.md */
export interface Client {
  /** Its name in OpenID Connect. Never changes. */
  id: string;
  /** Shown to people. */
  name: string;
  /** Its address and secret are in the settings <setting>_ORIGIN and <setting>_CLIENT_SECRET. */
  setting: string;
  /** The path on its site where a sign-in ends. */
  callback: string;
  /** The service does not start without its settings. Another client is left out when it has none. */
  required?: true;
  /** What it may ask a wallet to sign: these messages in this domain, exactly these fields, and nothing else. */
  signs?: {
    domain: { name: string; version: string };
    messages: Record<string, readonly { name: string; type: string }[]>;
  };
  /** Its server asks for pictures on behalf of its visitors, and may say for whom. */
  namesVisitors?: true;
}

/** A client with its settings. */
export interface ClientInfo extends Client {
  origin: string;
  secret: string;
}

/** The address "/" of this service leads to the first one. */
export const CLIENTS: Client[] = [wiki, forum];
