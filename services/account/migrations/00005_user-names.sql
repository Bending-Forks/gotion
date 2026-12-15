-- +goose Up
-- The first and last name of a user, each empty when the user gave none.
ALTER TABLE users
    ADD COLUMN first_name text NOT NULL DEFAULT '',
    ADD COLUMN last_name text NOT NULL DEFAULT '';

-- +goose Down
ALTER TABLE users DROP COLUMN last_name, DROP COLUMN first_name;
