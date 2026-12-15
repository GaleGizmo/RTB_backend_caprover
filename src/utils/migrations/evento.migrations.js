const Evento = require("../../api/evento/evento.model");

const markExistingEventsAsSent = async () => {
  const resultado = await Evento.updateMany(
    { sentToUsers: { $exists: false } },
    { $set: { sentToUsers: true } },
  );

  return {
    modifiedCount: resultado.modifiedCount,
    matchedCount: resultado.matchedCount,
  };
};

const eventoMigrations = {
  "mark-events-as-sent": markExistingEventsAsSent,
};

const runEventoMigration = async (migration) => {
  const migrationRunner = eventoMigrations[migration];

  if (!migrationRunner) {
    throw new Error(`Migración no autorizada: ${migration}`);
  }

  const result = await migrationRunner();
  return { migration, result };
};

module.exports = {
  eventoMigrationNames: Object.freeze(Object.keys(eventoMigrations)),
  runEventoMigration,
};
