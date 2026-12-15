export interface paths {
    "/v1/workspaces/{workspaceId}/members": {
        parameters: {
            query?: never;
            header: {
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                workspaceId: components["parameters"]["WorkspaceId"];
            };
            cookie?: never;
        };
        get: operations["listMembers"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/workspaces/{workspaceId}/members/{memberId}": {
        parameters: {
            query?: never;
            header: {
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                workspaceId: components["parameters"]["WorkspaceId"];
                memberId: components["parameters"]["MemberId"];
            };
            cookie?: never;
        };
        get?: never;
        put?: never;
        post?: never;
        delete: operations["removeMember"];
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/workspaces/{workspaceId}/members/{memberId}/role": {
        parameters: {
            query?: never;
            header: {
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                workspaceId: components["parameters"]["WorkspaceId"];
                memberId: components["parameters"]["MemberId"];
            };
            cookie?: never;
        };
        get?: never;
        put: operations["changeMemberRole"];
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/workspaces/{workspaceId}/leave": {
        parameters: {
            query?: never;
            header: {
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                workspaceId: components["parameters"]["WorkspaceId"];
            };
            cookie?: never;
        };
        get?: never;
        put?: never;
        post: operations["leaveWorkspace"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/workspaces/{workspaceId}/invitations": {
        parameters: {
            query?: never;
            header: {
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                workspaceId: components["parameters"]["WorkspaceId"];
            };
            cookie?: never;
        };
        get: operations["listInvitations"];
        put?: never;
        post: operations["inviteMember"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/workspaces/{workspaceId}/invitations/{inviteeId}/accept": {
        parameters: {
            query?: never;
            header: {
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                workspaceId: components["parameters"]["WorkspaceId"];
                inviteeId: components["parameters"]["InviteeId"];
            };
            cookie?: never;
        };
        get?: never;
        put?: never;
        post: operations["acceptInvitation"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/v1/workspaces/{workspaceId}/invitations/{inviteeId}/decline": {
        parameters: {
            query?: never;
            header: {
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                workspaceId: components["parameters"]["WorkspaceId"];
                inviteeId: components["parameters"]["InviteeId"];
            };
            cookie?: never;
        };
        get?: never;
        put?: never;
        post: operations["declineInvitation"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/internal/v1/workspaces/{workspaceId}/members/{memberId}/role": {
        parameters: {
            query?: never;
            header?: never;
            path: {
                workspaceId: components["parameters"]["WorkspaceId"];
                memberId: components["parameters"]["MemberId"];
            };
            cookie?: never;
        };
        get: operations["getRole"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/internal/v1/workspaces/{workspaceId}/members": {
        parameters: {
            query?: never;
            header?: never;
            path: {
                workspaceId: components["parameters"]["WorkspaceId"];
            };
            cookie?: never;
        };
        get: operations["findMembers"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/internal/v1/users/{userId}/workspaces": {
        parameters: {
            query?: never;
            header?: never;
            path: {
                userId: components["schemas"]["Id"];
            };
            cookie?: never;
        };
        get: operations["getUserWorkspaces"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/internal/v1/users/{userId}/fellows": {
        parameters: {
            query?: never;
            header?: never;
            path: {
                userId: components["schemas"]["Id"];
            };
            cookie?: never;
        };
        get: operations["findFellows"];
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
        WorkspaceRole: {
            workspaceId: components["schemas"]["Id"];
            role: components["schemas"]["Role"];
        };
        Id: string;
        Role: "Admin" | "Editor" | "Viewer";
        RoleBody: {
            role: components["schemas"]["Role"];
        };
        Member: {
            userId: components["schemas"]["Id"];
            role: components["schemas"]["Role"];
        };
        Members: {
            members: components["schemas"]["Member"][];
        };
        Invitation: {
            inviteeId: components["schemas"]["Id"];
            role: components["schemas"]["Role"];
            invitedBy: components["schemas"]["Id"];
        };
        Problem: {
            type?: string;
            title: string;
            status: number;
            detail?: string;
        };
    };
    responses: {
        BadRequest: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/problem+json": components["schemas"]["Problem"];
            };
        };
        NotAdmin: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/problem+json": components["schemas"]["Problem"];
            };
        };
        NotFound: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/problem+json": components["schemas"]["Problem"];
            };
        };
        LastAdmin: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/problem+json": components["schemas"]["Problem"];
            };
        };
        NoInvitation: {
            headers: {
                [name: string]: unknown;
            };
            content: {
                "application/problem+json": components["schemas"]["Problem"];
            };
        };
    };
    parameters: {
        XUserId: components["schemas"]["Id"];
        WorkspaceId: components["schemas"]["Id"];
        MemberId: components["schemas"]["Id"];
        InviteeId: components["schemas"]["Id"];
    };
    requestBodies: never;
    headers: never;
    pathItems: never;
}
export type $defs = Record<string, never>;
export interface operations {
    listMembers: {
        parameters: {
            query?: never;
            header: {
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                workspaceId: components["parameters"]["WorkspaceId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Members"];
                };
            };
            400: components["responses"]["BadRequest"];
            404: components["responses"]["NotFound"];
        };
    };
    removeMember: {
        parameters: {
            query?: never;
            header: {
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                workspaceId: components["parameters"]["WorkspaceId"];
                memberId: components["parameters"]["MemberId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            400: components["responses"]["BadRequest"];
            403: components["responses"]["NotAdmin"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["LastAdmin"];
        };
    };
    changeMemberRole: {
        parameters: {
            query?: never;
            header: {
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                workspaceId: components["parameters"]["WorkspaceId"];
                memberId: components["parameters"]["MemberId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["RoleBody"];
            };
        };
        responses: {
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            400: components["responses"]["BadRequest"];
            403: components["responses"]["NotAdmin"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["LastAdmin"];
        };
    };
    leaveWorkspace: {
        parameters: {
            query?: never;
            header: {
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                workspaceId: components["parameters"]["WorkspaceId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            400: components["responses"]["BadRequest"];
            404: components["responses"]["NotFound"];
            409: components["responses"]["LastAdmin"];
        };
    };
    listInvitations: {
        parameters: {
            query?: never;
            header: {
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                workspaceId: components["parameters"]["WorkspaceId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        invitations: components["schemas"]["Invitation"][];
                    };
                };
            };
            400: components["responses"]["BadRequest"];
            404: components["responses"]["NotFound"];
        };
    };
    inviteMember: {
        parameters: {
            query?: never;
            header: {
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                workspaceId: components["parameters"]["WorkspaceId"];
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    email: string;
                    role: components["schemas"]["Role"];
                };
            };
        };
        responses: {
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Invitation"];
                };
            };
            400: components["responses"]["BadRequest"];
            403: components["responses"]["NotAdmin"];
            404: components["responses"]["NotFound"];
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"];
                };
            };
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"];
                };
            };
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
    acceptInvitation: {
        parameters: {
            query?: never;
            header: {
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                workspaceId: components["parameters"]["WorkspaceId"];
                inviteeId: components["parameters"]["InviteeId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            400: components["responses"]["BadRequest"];
            404: components["responses"]["NoInvitation"];
        };
    };
    declineInvitation: {
        parameters: {
            query?: never;
            header: {
                "X-User-Id": components["parameters"]["XUserId"];
            };
            path: {
                workspaceId: components["parameters"]["WorkspaceId"];
                inviteeId: components["parameters"]["InviteeId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            204: {
                headers: {
                    [name: string]: unknown;
                };
                content?: never;
            };
            400: components["responses"]["BadRequest"];
            404: components["responses"]["NoInvitation"];
        };
    };
    getRole: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                workspaceId: components["parameters"]["WorkspaceId"];
                memberId: components["parameters"]["MemberId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RoleBody"];
                };
            };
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
    findMembers: {
        parameters: {
            query: {
                userId: components["schemas"]["Id"][];
            };
            header?: never;
            path: {
                workspaceId: components["parameters"]["WorkspaceId"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Members"];
                };
            };
            400: components["responses"]["BadRequest"];
        };
    };
    getUserWorkspaces: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                userId: components["schemas"]["Id"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        workspaces: components["schemas"]["WorkspaceRole"][];
                        invitations?: components["schemas"]["WorkspaceRole"][];
                    };
                };
            };
        };
    };
    findFellows: {
        parameters: {
            query: {
                userId: components["schemas"]["Id"][];
            };
            header?: never;
            path: {
                userId: components["schemas"]["Id"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        fellows: {
                            userId: components["schemas"]["Id"];
                        }[];
                    };
                };
            };
            400: components["responses"]["BadRequest"];
        };
    };
}
