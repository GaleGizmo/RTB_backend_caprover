require("dotenv").config();
const mongoose = require("mongoose");
const { runEventoMigration } = require("./evento.migrations");

const databaseUrl =
  process.env.MIGRATION_DB_URL ||
  process.env.DB_URL ||
  process.env.CAPROVER_DB_URL;

const markExistingEventsAsSent = async () => {
  if (!databaseUrl) {
    throw new Error(
      "Configura MIGRATION_DB_URL, DB_URL o CAPROVER_DB_URL antes de ejecutar la migración",
    );
  }

  await mongoose.connect(databaseUrl, { serverSelectionTimeoutMS: 10000 });

  const { result } = await runEventoMigration("mark-events-as-sent");

  console.log(
    `${result.modifiedCount} eventos existentes marcados como enviados`,
  );
};

markExistingEventsAsSent()
  .catch((error) => {
    if (
      error.cause?.code === "ECONNREFUSED" ||
      error.message.includes("ECONNREFUSED")
    ) {
      console.error(
        "MongoDB rechazó la conexión. Ejecuta la migración desde el contenedor del backend o habilita el acceso externo al puerto configurado.",
      );
    } else {
      console.error("Error al migrar el estado de envío de eventos:", error);
    }
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
