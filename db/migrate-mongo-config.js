'use strict';
/** migrate-mongo configuration. The URL and database come from the environment (see docker-compose.yml). */
module.exports = {
  mongodb: {
    url: process.env.MONGO_URL || 'mongodb://localhost:27017',
    databaseName: process.env.MONGO_DB || 'synpdf',
    options: { serverSelectionTimeoutMS: 10000 },
  },
  migrationsDir: 'migrations',
  // Applied migrations are recorded here, so `up` only runs new ones.
  changelogCollectionName: 'changelog',
  // Lock so two migrate runs at the same time cannot both apply a migration.
  lockCollectionName: 'changelog_lock',
  lockTtl: 300,
  migrationFileExtension: '.js',
  useFileHash: false,
  moduleSystem: 'commonjs',
};
