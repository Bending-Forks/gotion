-- +goose Up
-- The failed sign-ins of each user within the window of the throttle. An attempt counts as failed from its start until its password is found right, and each new attempt deletes those of its user out of the window.
CREATE TABLE failed_sign_ins (
    attempt_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users,
    failed_at timestamptz NOT NULL
);

CREATE INDEX failed_sign_ins_user_id_idx ON failed_sign_ins (user_id);

-- +goose Down
DROP TABLE failed_sign_ins;
