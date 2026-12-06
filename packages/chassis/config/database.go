package config

// DatabaseURL reads the connection URL of the service's PostgreSQL from DATABASE_URL, which has no default.
func DatabaseURL() (string, error) {
	return required("DATABASE_URL")
}
