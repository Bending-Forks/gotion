export interface paths {
    "/v1/directory": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * The Workspace directory of the signed-in user
         * @description Every workspace the user is a member of, with its name and the role of the user, the main workspace marked. A workspace deleted in Account is left out.
         */
        get: operations["getDirectory"];
        put?: never;
        post?: never;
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
        Directory: {
            workspaces: components["schemas"]["DirectoryEntry"][];
            /** @description Pending invitations for the signed-in user */
            invitations?: components["schemas"]["DirectoryInvitation"][];
        };
        DirectoryInvitation: {
            /** Format: uuid */
            workspaceId: string;
            name: string;
            /** @enum {string} */
            role: "Admin" | "Editor" | "Viewer";
            /** Format: uuid */
            inviteeId: string;
        };
        DirectoryEntry: {
            /** Format: uuid */
            workspaceId: string;
            name: string;
            /** @enum {string} */
            role: "Admin" | "Editor" | "Viewer";
            main: boolean;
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
    responses: never;
    parameters: never;
    requestBodies: never;
    headers: never;
    pathItems: never;
}
export type $defs = Record<string, never>;
export interface operations {
    getDirectory: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description The directory, empty if the user belongs to no workspace */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Directory"];
                };
            };
            /** @description The sign-in token is missing, invalid or expired */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"];
                };
            };
            /** @description Membership or Account did not answer, so the directory is not given incomplete */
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
}
