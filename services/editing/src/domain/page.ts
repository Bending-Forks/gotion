import type { PageId } from '@gotion/crdt';
import { RealTimeEditingSession } from './session.ts';

export type WorkspaceId = string;

/** The title, icon and cover of a page. */
export type PageMetadata = {
  /** Plain text on one line, of at most 200 characters; empty until one is set. */
  readonly title: string;
  /** The name of an icon of the Lucide set, which the client draws. */
  readonly icon?: string;
  /** An http or https link to an image. */
  readonly cover?: string;
};

/** Why a page is deleted: the root page goes only with its workspace, a sub-page only with its page block. */
export type DeletionCause = { readonly kind: 'workspaceDeleted'; readonly workspace: WorkspaceId } | { readonly kind: 'pageBlockDeleted' };

/** Page Metadata Changed: the page has new metadata. */
export type PageMetadataChanged = { readonly pageId: PageId; readonly metadata: PageMetadata };

/** Page Deleted: the page is gone for good, with its content. */
export type PageDeleted = { readonly pageId: PageId };

/** A command on a page broke one of its rules. */
export class PageError extends Error {
  override name = 'PageError';
}

// The same characters the contract of Set title, icon, cover refuses: C0, DEL, C1 and the line and paragraph separators.
const CONTROL = /[\p{Cc}\u2028\u2029]/u;
const ICON = /^[A-Z][A-Za-z0-9]{0,63}$/;
// The syntax of RFC 3986: user information, a host, where only an IPv6 address has brackets, and a port, then a path, a query and a fragment, each of the characters it allows, with a % only before a percent-encoded byte. So no space, no backslash, and no NUL, which PostgreSQL could not store either.
const CHAR = String.raw`(?:[\w\-.~!$&'()*+,;=]|%[0-9A-Fa-f]{2})`;
const PCHAR = String.raw`(?:${CHAR}|[:@])`;
const COVER = new RegExp(String.raw`^https?://(?:(?:${CHAR}|:)*@)?(?:\[[0-9A-Fa-f:.]+\]|${CHAR}+)(?::[0-9]*)?(?:/(?:${PCHAR}|/)*)?(?:\?(?:${PCHAR}|[/?])*)?(?:#(?:${PCHAR}|[/?])*)?$`);
// The form crypto.randomUUID and PostgreSQL write, so that an id has one spelling only.
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function checked({ title, icon, cover }: PageMetadata): PageMetadata {
  // A character is a code point, as maxLength counts it in the contract.
  if (!title.isWellFormed() || CONTROL.test(title) || [...title].length > 200) throw new PageError('the title must be plain text on one line, of at most 200 characters');
  if (icon !== undefined && !ICON.test(icon)) throw new PageError('the icon must be the name of a Lucide icon');
  if (cover !== undefined && !(cover.length <= 2048 && COVER.test(cover) && URL.canParse(cover))) throw new PageError('the cover must be an http or https link of at most 2048 characters');
  return Object.freeze({ title, ...(icon === undefined ? {} : { icon }), ...(cover === undefined ? {} : { cover }) });
}

/**
 * The root of the Page aggregate: a document of a workspace with its metadata. It
 * has two forms, {@link RootPage} and {@link SubPage}, and a page never turns from one into the other.
 */
export abstract class Page {
  readonly id: PageId;
  /** The workspace of the page, which never changes: a `PageId` does not tell it. */
  readonly workspace: WorkspaceId;
  #metadata: PageMetadata;

  protected constructor(id: PageId, workspace: WorkspaceId, metadata: PageMetadata) {
    if (!UUID.test(id)) throw new PageError('the id of a page must be a UUID in lower case');
    this.id = id;
    this.workspace = workspace;
    this.#metadata = checked(metadata);
  }

  get metadata(): PageMetadata {
    return this.#metadata;
  }

  /** Set title, icon, cover: replaces the metadata, so leaving out the icon or the cover removes it. */
  setMetadata(metadata: PageMetadata): PageMetadataChanged {
    this.#metadata = checked(metadata);
    return { pageId: this.id, metadata: this.#metadata };
  }

  /**
   * Creates the sub-page whose page block, holding `id`, was inserted in the tree of this page: in
   * the same workspace, with this page as its parent. This page does not change.
   */
  createSubPage(id: PageId): SubPage {
    return new SubPage(id, this.workspace, this.id);
  }

  /**
   * Opens the Real-time Editing Session of this page, which the first Join session needs: a session
   * exists only for a page that exists. This page does not change.
   */
  openSession(): RealTimeEditingSession {
    return new RealTimeEditingSession(this.id, this.workspace);
  }

  /** Delete page, final: throws {@link PageError} if `cause` may not delete this form of page. */
  abstract delete(cause: DeletionCause): PageDeleted;
}

/**
 * The one page of a workspace with no parent, created by the policy on Workspace Created; the
 * database refuses a second one in the same workspace.
 */
export class RootPage extends Page {
  constructor(id: PageId, workspace: WorkspaceId, metadata: PageMetadata = { title: '' }) {
    super(id, workspace, metadata);
  }

  delete(cause: DeletionCause): PageDeleted {
    // A UUID may come in upper case, as the event allows, while PostgreSQL gives it back in lower case.
    if (cause.kind !== 'workspaceDeleted' || cause.workspace.toLowerCase() !== this.workspace.toLowerCase()) throw new PageError('a root page is deleted only together with its workspace');
    return { pageId: this.id };
  }
}

/**
 * A page whose page block lives in the tree of its parent. A new one comes from
 * {@link Page.createSubPage} on the parent; the constructor rebuilds a stored one.
 */
export class SubPage extends Page {
  readonly parent: PageId;

  constructor(id: PageId, workspace: WorkspaceId, parent: PageId, metadata: PageMetadata = { title: '' }) {
    super(id, workspace, metadata);
    if (id === parent) throw new PageError('a sub-page cannot be its own parent');
    this.parent = parent;
  }

  delete(cause: DeletionCause): PageDeleted {
    if (cause.kind !== 'pageBlockDeleted') throw new PageError('a sub-page is deleted only together with its page block');
    return { pageId: this.id };
  }
}
