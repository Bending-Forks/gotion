export interface paths {
    "/v1/pages/{pageId}/threads": {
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
        /**
         * The threads of a page
         * @description Every thread anchored to the page or to one of its blocks, resolved ones included, each with its comments in the order they were posted. A page with no thread, and a page of a workspace the user is not a member of, are both answered with no thread (QA-06).
         */
        get: operations["listThreads"];
        put?: never;
        /**
         * Post comment, opening a thread
         * @description Opens a thread on the page, or on one of its blocks, with its first comment. The anchor never changes afterwards, and the thread belongs to the workspace Editing gives for the page.
         */
        post: operations["openThread"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/threads/{threadId}/comments": {
        parameters: {
            query?: never;
            header: {
                /** @description The signed-in user, set by the API gateway from the sign-in token */
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                threadId: components["parameters"]["ThreadId"];
            };
            cookie?: never;
        };
        get?: never;
        put?: never;
        /** Post comment in an open thread */
        post: operations["postComment"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/threads/{threadId}/resolve": {
        parameters: {
            query?: never;
            header: {
                /** @description The signed-in user, set by the API gateway from the sign-in token */
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                threadId: components["parameters"]["ThreadId"];
            };
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Resolve thread
         * @description Marks the thread as resolved; it accepts no further comments.
         */
        post: operations["resolveThread"];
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
        Id: string;
        /** @description A block, unique in its page: the replica that inserted it and the Lamport counter of that insertion, as in the protocol of the CRDT package and in Block Deleted of Editing. */
        BlockId: {
            replica: number;
            counter: number;
        };
        NewComment: {
            /** @description The comment, in Markdown */
            text: string;
            /** @description The users mentioned in the comment, each a member of the workspace. With the author they are at most 100, the most Membership is asked about in one query. */
            mentions?: components["schemas"]["Id"][];
        };
        Comment: {
            commentId: components["schemas"]["Id"];
            authorId: components["schemas"]["Id"];
            text: string;
            mentions: components["schemas"]["Id"][];
        };
        Thread: {
            threadId: components["schemas"]["Id"];
            pageId: components["schemas"]["Id"];
            /** @description The block of the anchor; absent for a thread on the whole page */
            blockId?: components["schemas"]["BlockId"];
            resolved: boolean;
            /** @description The comments in the order they were posted, the first one opened the thread */
            comments: components["schemas"]["Comment"][];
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
        /** @description The page does not exist or the user is not a member of its workspace; the two are answered alike (QA-06) */
        PageNotFound: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/problem+json": components["schemas"]["Problem"];
            };
        };
        /** @description The thread does not exist or the user is not a member of its workspace; the two are answered alike (QA-06) */
        ThreadNotFound: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/problem+json": components["schemas"]["Problem"];
            };
        };
        /** @description The thread is resolved and accepts no further comments */
        Resolved: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/problem+json": components["schemas"]["Problem"];
            };
        };
        /** @description A user mentioned in the comment is not a member of the workspace */
        NotMember: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/problem+json": components["schemas"]["Problem"];
            };
        };
        /** @description Membership or Editing did not answer, so the command is refused (fail closed) */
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
        XUserId: components["schemas"]["Id"];
        PageId: components["schemas"]["Id"];
        ThreadId: components["schemas"]["Id"];
    };
    requestBodies: never;
    headers: never;
    pathItems: never;
}
export type $defs = Record<string, never>;
export interface operations {
    listThreads: {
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
        requestBody?: never;
        responses: {
            /** @description The threads of the page */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        threads: components["schemas"]["Thread"][];
                    };
                };
            };
            400: components["responses"]["BadRequest"];
            503: components["responses"]["Unavailable"];
        };
    };
    openThread: {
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
                "application/json": components["schemas"]["NewComment"] & {
                    /** @description The block the thread is anchored to; without it the thread is on the whole page */
                    blockId?: components["schemas"]["BlockId"];
                };
            };
        };
        responses: {
            /** @description The thread is open, with its first comment */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Thread"];
                };
            };
            400: components["responses"]["BadRequest"];
            404: components["responses"]["PageNotFound"];
            422: components["responses"]["NotMember"];
            503: components["responses"]["Unavailable"];
        };
    };
    postComment: {
        parameters: {
            query?: never;
            header: {
                /** @description The signed-in user, set by the API gateway from the sign-in token */
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                threadId: components["parameters"]["ThreadId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["NewComment"];
            };
        };
        responses: {
            /** @description The comment is in the thread */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Comment"];
                };
            };
            400: components["responses"]["BadRequest"];
            404: components["responses"]["ThreadNotFound"];
            409: components["responses"]["Resolved"];
            422: components["responses"]["NotMember"];
            503: components["responses"]["Unavailable"];
        };
    };
    resolveThread: {
        parameters: {
            query?: never;
            header: {
                /** @description The signed-in user, set by the API gateway from the sign-in token */
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                threadId: components["parameters"]["ThreadId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The thread is resolved */
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            400: components["responses"]["BadRequest"];
            404: components["responses"]["ThreadNotFound"];
            409: components["responses"]["Resolved"];
            503: components["responses"]["Unavailable"];
        };
    };
}
