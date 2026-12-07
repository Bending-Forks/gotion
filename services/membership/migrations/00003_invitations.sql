-- +goose Up
-- The pending invitations of a Workspace Membership, at most one per invitee; an answered invitation is deleted.
CREATE TABLE invitations (
    workspace_id uuid NOT NULL,
    invitee_id uuid NOT NULL,
    role text NOT NULL CHECK (role IN ('Admin', 'Editor', 'Viewer')),
    invited_by uuid NOT NULL,
    PRIMARY KEY (workspace_id, invitee_id)
);

-- +goose Down
DROP TABLE invitations;
