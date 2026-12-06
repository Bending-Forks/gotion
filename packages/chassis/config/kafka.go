package config

import "strings"

// KafkaBrokers reads the Kafka brokers from KAFKA_BROKERS, separated by commas, which has no default.
func KafkaBrokers() ([]string, error) {
	brokers, err := required("KAFKA_BROKERS")
	if err != nil {
		return nil, err
	}
	return strings.Split(brokers, ","), nil
}
