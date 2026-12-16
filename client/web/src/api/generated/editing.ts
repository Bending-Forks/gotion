export interface paths {
    "/internal/v1/pages/{pageId}/workspace": {
        parameters: {
            query?: never;
            header?: never;
            path: {
                pageId: components["parameters"]["PageId"];
            };
            cookie?: never;
        };
        /**
         * The workspace of a page, for Discussion
         * @description A PageId does not tell its workspace, so Discussion asks it when it opens a thread on the page and keeps it with the thread: a page never changes workspace.
         */
        get: operations["getPageWorkspace"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/pages/{pageId}/metadata": {
        parameters: {
            query?: never;
            header: {
                /** @description The signed-in user, set by the API gateway from the sign-in token */
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                pageId: components["parameters"]["PageId"];
            };
            cookie?: never;
        };
        get?: never;
        /**
         * Set title, icon, cover
         * @description Replaces the metadata of the page; leaving out the icon or the cover removes it. Only a role that may change the content: Editing reads its local copy of the roles, and asks Membership only when the copy has no row for the user.
         */
        put: operations["setPageMetadata"];
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/workspaces/{workspaceId}/pages": {
        parameters: {
            query?: never;
            header: {
                /** @description The signed-in user, set by the API gateway from the sign-in token */
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                workspaceId: string;
            };
            cookie?: never;
        };
        /**
         * The page tree of a workspace
         * @description Every page of the workspace, in no order, each with its parent, title, icon and cover; the root page is the one with no parent, and it gives the client its PageId. Any member reads it, whatever the role: Editing reads its local copy of the roles, and asks Membership only when the copy has no row for the user. Right after Workspace Created the root page may not be there yet, since a policy creates it: the client asks again. The tree does not keep the order of the sub-pages of a page.
         */
        get: operations["getPageTree"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/workspaces/{workspaceId}/export": {
        parameters: {
            query?: never;
            header: {
                /** @description The signed-in user, set by the API gateway from the sign-in token */
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                workspaceId: string;
            };
            cookie?: never;
        };
        /**
         * Download the workspace as Markdown
         * @description Only an Admin may export. Editing checks the role with Membership before reading the pages. A ZIP entry holds one UTF-8 Markdown page, named by its UUID, with relative links to its sub-pages. Discard an interrupted download and retry.
         */
        get: operations["exportWorkspace"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/pages/{pageId}/measures": {
        parameters: {
            query?: never;
            header: {
                /** @description The signed-in user, set by the API gateway from the sign-in token */
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                pageId: components["parameters"]["PageId"];
            };
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Send the measures of the client
         * @description The times the client measured on the page, which Editing exposes on /metrics. They go off the WebSocket of the session, so they never delay the operations they measure. Any signed-in user may send them: they change no page and tell nothing of one, so the role is not asked.
         */
        post: operations["sendMeasures"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
}
export type webhooks = Record<string, never>;
export interface components {
    schemas: {
        /** Format: uuid */
        PageId: string;
        PageMetadata: {
            /** @description Plain text on one line; a new page has an empty title until one is set */
            title: string;
            /**
             * @description The name of an icon of the Lucide set, which the client draws, so the page stores no image
             * @example FlaskConical
             */
            icon?: string;
            /**
             * Format: uri
             * @description An HTTP or HTTPS link to the cover image. File uploads are unsupported.
             */
            cover?: string;
        };
        PageTree: {
            pages: components["schemas"]["PageTreeEntry"][];
        };
        /** @description A page of the tree, with its metadata */
        PageTreeEntry: components["schemas"]["PageMetadata"] & {
            pageId: components["schemas"]["PageId"];
            /** @description The page whose page block holds this one; the root page has none */
            parentId?: components["schemas"]["PageId"];
        };
        Measures: {
            measures: {
                /**
                 * @description render, from a keystroke to its render; ack, from a keystroke to the arrival of its ack; remoteRender, from the arrival of the operation of another collaborator to its render, plus the last round trip the client timed; interactive, from opening the page to the page accepting input
                 * @enum {string}
                 */
                measure: "render" | "ack" | "remoteRender" | "interactive";
                seconds: number;
            }[];
        };
        /** @description An error, as in RFC 9457 */
        Problem: {
            /** Format: uri-reference */
            type?: string;
            title: string;
            status: number;
            detail?: string;
        };
    };
    responses: {
        /** @description The request does not match its schema */
        BadRequest: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/problem+json": components["schemas"]["Problem"];
            };
        };
        /** @description The user is a member of the workspace, with a role that may only read the content */
        ReadOnly: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/problem+json": components["schemas"]["Problem"];
            };
        };
        /** @description The page does not exist or the user is not a member of its workspace; the two are answered alike */
        NotFound: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/problem+json": components["schemas"]["Problem"];
            };
        };
        /** @description The local copy of the roles has no row for the user and Membership did not answer, so the command is refused (fail closed) */
        Unavailable: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/problem+json": components["schemas"]["Problem"];
            };
        };
    };
    parameters: {
        /** @description The signed-in user, set by the API gateway from the sign-in token */
        XUserId: string;
        PageId: components["schemas"]["PageId"];
    };
    requestBodies: never;
    headers: never;
    pathItems: never;
}
export type $defs = Record<string, never>;
export interface operations {
    getPageWorkspace: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                pageId: components["parameters"]["PageId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The workspace of the page */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /** Format: uuid */
                        workspaceId: string;
                    };
                };
            };
            /** @description The page does not exist */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    setPageMetadata: {
        parameters: {
            query?: never;
            header: {
                /** @description The signed-in user, set by the API gateway from the sign-in token */
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                pageId: components["parameters"]["PageId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["PageMetadata"];
            };
        };
        responses: {
            /** @description The page has the new metadata */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            400: components["responses"]["BadRequest"];
            403: components["responses"]["ReadOnly"];
            404: components["responses"]["NotFound"];
            503: components["responses"]["Unavailable"];
        };
    };
    getPageTree: {
        parameters: {
            query?: never;
            header: {
                /** @description The signed-in user, set by the API gateway from the sign-in token */
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                workspaceId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The pages of the workspace */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["PageTree"];
                };
            };
            400: components["responses"]["BadRequest"];
            /** @description The workspace does not exist or the user is not a member of it; the two are answered alike */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"];
                };
            };
            503: components["responses"]["Unavailable"];
        };
    };
    exportWorkspace: {
        parameters: {
            query?: never;
            header: {
                /** @description The signed-in user, set by the API gateway from the sign-in token */
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                workspaceId: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The complete workspace archive */
            200: {
                headers: {
                    /** @description Attachment named workspace-{workspaceId}.zip */
                    "Content-Disposition"?: string;
                    "Cache-Control"?: "private, no-store";
                    [name: string]: unknown;
                };
                content: {
                    "application/zip": string;
                };
            };
            400: components["responses"]["BadRequest"];
            /** @description Only an Admin may export */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"];
                };
            };
            /** @description The workspace does not exist or the user is not a member */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"];
                };
            };
            /** @description Membership could not verify the role or the page tree is incomplete */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    sendMeasures: {
        parameters: {
            query?: never;
            header: {
                /** @description The signed-in user, set by the API gateway from the sign-in token */
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                pageId: components["parameters"]["PageId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["Measures"];
            };
        };
        responses: {
            /** @description The measures are recorded */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            400: components["responses"]["BadRequest"];
        };
    };
}
