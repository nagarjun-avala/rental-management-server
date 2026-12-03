process.env.NODE_ENV = "test";
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? "postgresql://homeledger:homeledger@localhost:5432/homeledger_test";
process.env.JWT_ACCESS_SECRET = "test-secret-test-secret-test-secret-1234";
process.env.STORAGE_DRIVER = "local";
process.env.LOCAL_UPLOAD_DIR = ".uploads-test";
process.env.PUBLIC_API_URL = "http://localhost:4000";
