FROM localstack/localstack:4.7.0

COPY init/10-create-sqs-queues.sh /etc/localstack/init/ready.d/10-create-sqs-queues.sh
RUN chmod +x /etc/localstack/init/ready.d/10-create-sqs-queues.sh
