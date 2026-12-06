package config

// TokenPrivateKey reads TOKEN_PRIVATE_KEY, the Ed25519 private key in PEM that signs the sign-in token, set from a Secret. Only Account needs it.
func TokenPrivateKey() ([]byte, error) {
	key, err := required("TOKEN_PRIVATE_KEY")
	return []byte(key), err
}

// TokenPublicKey reads TOKEN_PUBLIC_KEY, the Ed25519 public key in PEM that checks the sign-in token. Only the gateway needs it.
func TokenPublicKey() ([]byte, error) {
	key, err := required("TOKEN_PUBLIC_KEY")
	return []byte(key), err
}
