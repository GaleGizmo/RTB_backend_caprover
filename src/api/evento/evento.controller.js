const { checkMandatoryFields } = require("../../middleware/checkfields");
const { deleteImg } = require("../../middleware/deleteImg");
const {
  enviarCorreoEventos,
  enviarCorreccionEvento,
  enviarReminderEventos,
  notificarNuevoEvento,
} = require("../../utils/email");

const { DateTime } = require("luxon");
const User = require("../usuario/usuario.model");
const Evento = require("./evento.model");
const { nanoid } = require("nanoid");
const { addEventoToFestival } = require("../festival/festival.controller");
const {
  eventoMigrationNames,
  runEventoMigration,
} = require("../../utils/migrations/evento.migrations");
const ZONA = "Europe/Madrid";
//recoge todos los eventos de la BBDD
const getAllEventos = async (req, res, next) => {
  try {
    const eventos = await Evento.find({ status: { $ne: "draft" } }).populate(
      "location",
    );
    eventos.sort((a, b) => a.date_start - b.date_start);
    return res.json(eventos);
  } catch (error) {
    return next(error);
  }
};

const getEventosDesdeHoy = async (req, res, next) => {
  try {
    const hoy = DateTime.now().setZone(ZONA).startOf("day").toUTC().toJSDate();

    const eventos = await Evento.find({
      date_start: { $gte: hoy },
      status: { $ne: "draft" },
    }).populate("location");

    // Los eventos destacados aparecen primero; entre iguales, orden cronológico
    eventos.sort((a, b) => {
      if (a.highlighted && !b.highlighted) return -1;
      if (!a.highlighted && b.highlighted) return 1;
      return a.date_start - b.date_start;
    });

    return res.json(eventos);
  } catch (error) {
    return next(error);
  }
};

// Proyección mínima: solo los campos necesarios para renderizar el calendario y reducir payload
const getEventosParaCalendar = async (req, res, next) => {
  try {
    const eventos = await Evento.find(
      { status: { $ne: "draft" } },
      "_id title date_start",
    );

    return res.json(eventos);
  } catch (error) {
    return next(error);
  }
};

const getEventosEntreFechas = async (req, res, next) => {
  try {
    const { startDate, endDate } = req.body;

    const eventos = await Evento.find({
      date_start: {
        $gte: startDate,
        $lte: endDate,
      },
      status: { $ne: "draft" },
    }).populate("location");
    eventos.sort((a, b) => a.date_start - b.date_start);

    return res.json(eventos);
  } catch (error) {
    return next(error);
  }
};

// Devuelve los eventos que ocurren mañana o en exactamente 6 días.
// Se usa para enviar recordatorios a usuarios que tienen esos eventos en favoritos
// con suficiente antelación (aviso a 1 día y a 1 semana vista).
const getEventosProximosFavoritos = async () => {
  const hoy = DateTime.now().setZone(ZONA).startOf("day");

  const fechaManana = hoy.plus({ days: 1 });
  const fechaUnaSemana = hoy.plus({ days: 6 });

  const eventosProximos = await Evento.find({
    $or: [
      {
        date_start: {
          $gte: fechaManana.toUTC().toJSDate(),
          $lt: fechaManana.plus({ days: 1 }).toUTC().toJSDate(),
        },
      },
      {
        date_start: {
          $gte: fechaUnaSemana.toUTC().toJSDate(),
          $lt: fechaUnaSemana.plus({ days: 1 }).toUTC().toJSDate(),
        },
      },
    ],
    status: { $nin: ["cancelled", "draft"] }, //descarta los que se hayan cancelado y los borradores
  }).populate("location");
  return eventosProximos;
};

const remindEvento = async () => {
  try {
    const eventosProximos = await getEventosProximosFavoritos();

    if (eventosProximos.length > 0) {
      const usuariosConEventoEnFavoritos = await User.find({
        favorites: { $in: eventosProximos.map((evento) => evento._id) },
      });

      if (usuariosConEventoEnFavoritos.length > 0) {
        // Se itera el cruce usuario×evento para enviar un correo personalizado
        // por cada evento próximo que esté en favoritos de ese usuario concreto.
        // La consulta previa filtra usuarios con al menos un favorito relevante
        // pero no especifica cuáles, de ahí la comprobación explícita interior.
        for (const usuario of usuariosConEventoEnFavoritos) {
          for (const evento of eventosProximos) {
            if (usuario.favorites && usuario.favorites.includes(evento._id)) {
              await enviarReminderEventos(evento, usuario);
            }
          }
        }
        console.log("Recordatorios de eventos enviados con éxito");
      } else {
        console.log("No hay usuarios con eventos en favoritos");
        return;
      }
    } else {
      console.log("No hay eventos próximos");
      return;
    }
  } catch (error) {
    console.error("Error al enviar los recordatorios de eventos:", error);
  }
};

const remindEventosHandler = async (req, res) => {
  try {
    await remindEvento();
    res
      .status(200)
      .send({ message: "Recordatorios de eventos enviados con éxito" });
  } catch (error) {
    res
      .status(500)
      .send({ error: "Error al enviar los recordatorios de eventos:" });
  }
};

// Busca los eventos de una ventana y descarta los que no deben incluirse en correos.
const getEventosAEnviar = async (fechaInicio, fechaFin, field) => {
  const query = {};
  query[field] = { $gte: fechaInicio, $lt: fechaFin };
  const eventosExcluidos = ["cancelled", "soldout", "draft"];
  const eventos = await Evento.find(query)
    .populate("location")
    .sort({ date_start: 1 });

  return eventos.filter(
    (evento) => !eventosExcluidos.includes(evento.status),
  );
};

// Envío secuencial con pausa entre correos para evitar superar el límite de tasa del servidor SMTP
const sendCorreos = async (usuarios, eventos, tipoCorreo) => {
  for (const usuario of usuarios) {
    await enviarCorreoEventos(usuario, eventos, tipoCorreo);
    await new Promise((resolve) => setTimeout(resolve, 500)); // Esperar 500 ms entre cada envío
  }
};

//manda por mail eventos de la semana
const sendEventosSemanales = async () => {
  try {
    const semanal = true;
    const hoy = DateTime.now().setZone(ZONA).startOf("day");

    const fechaInicio = hoy.toUTC().toJSDate();
    const fechaFin = hoy.plus({ days: 6 }).endOf("day").toUTC().toJSDate();

    //busca eventos en esa semana
    const eventosSemana = await getEventosAEnviar(
      fechaInicio,
      fechaFin,
      "date_start",
    );
    //busca usuarios que reciben la newsletter
    const usuarios = await User.find({ newsletter: true }, "email username");
    //envía los correos a los usuarios
    await sendCorreos(usuarios, eventosSemana, semanal);
    console.log({ message: "Eventos semanales enviados con éxito" });
  } catch (error) {
    console.error("Error al enviar eventos semanales:", error.message);
  }
};

const sendEventosSemanalesHandler = async (req, res) => {
  try {
    await sendEventosSemanales();
    res.status(200).send({ message: "Eventos enviados con éxito" });
  } catch (error) {
    res.status(500).send({ error: "Error al enviar eventos semanales" });
  }
};

let envioDiarioEnCurso = false;

const sendEventosDiarios = async () => {
  if (envioDiarioEnCurso) {
    const error = new Error("El envío diario de eventos ya está en curso");
    error.status = 409;
    throw error;
  }

  envioDiarioEnCurso = true;

  try {
    const semanal = false;
    const ahora = new Date();
    const eventosPendientes = await Evento.find({
      sentToUsers: false,
      date_start: { $gt: ahora },
      status: { $nin: ["cancelled", "soldout", "draft"] },
    })
      .populate("location")
      .sort({ date_start: 1 });

    if (eventosPendientes.length === 0) {
      return { eventosEnviados: 0, usuariosNotificados: 0 };
    }

    const usuarios = await User.find(
      { newevent: true },
      "email username",
    ).lean();

    await sendCorreos(usuarios, eventosPendientes, semanal);
    await Evento.updateMany(
      {
        _id: { $in: eventosPendientes.map((evento) => evento._id) },
        sentToUsers: false,
      },
      { $set: { sentToUsers: true } },
    );

    return {
      eventosEnviados: eventosPendientes.length,
      usuariosNotificados: usuarios.length,
    };
  } finally {
    envioDiarioEnCurso = false;
  }
};

const sendEventosDiariosHandler = async (req, res, next) => {
  try {
    const resultado = await sendEventosDiarios();

    if (resultado.eventosEnviados === 0) {
      return res.status(200).send({ message: "No se engadiron eventos" });
    }

    return res.status(200).send({
      message: "Eventos de hoxe enviados",
      ...resultado,
    });
  } catch (error) {
    console.error("Error al enviar eventos diarios:", error);
    if (error.status !== 409) {
      error.message = "Erro ao mandar eventos diarios";
    }
    return next(error);
  }
};

// Genera un shortURL de 4 caracteres garantizando unicidad en BD.
// El bucle reintenta en caso de colisión (estadísticamente muy improbable con nanoid).
async function generateUniqueShortUrl() {
  let unique = false;
  let shortUrl;

  while (!unique) {
    shortUrl = nanoid(4);
    const existingEvent = await Evento.findOne({ shortURL: shortUrl });
    if (!existingEvent) {
      unique = true;
    }
  }

  return shortUrl;
}

//Recogemos un evento por id
const getEventoById = async (req, res, next) => {
  try {
    const { idEvento } = req.params;
    let evento;
    if (idEvento.length === 4) {
      // Verifica si el parámetro es un shortURL
      evento = await Evento.findOne({ shortURL: idEvento }).populate(
        "location",
      );
    } else {
      // Si no, asume que es un evento_id
      evento = await Evento.findById(idEvento).populate("location");
    }
    return res.status(200).json(evento);
  } catch (error) {
    return next(error);
  }
};
//añade un evento a la BBDD
const setEvento = async (req, res, next) => {
  try {
    let { location, ...rest } = req.body;
    if (location === "") {
      location = undefined;
    }
    const shortURL = await generateUniqueShortUrl();
    const timestamp = new Date();
    const newEvento = new Evento({
      ...rest,
      location,
      shortURL,
      timestamp,
      sentToUsers: false,
    });
    if (req.file) {
      newEvento.image = req.file.path;
    }
    if (newEvento.festival) {
      // Fire-and-forget: no se espera para no bloquear la respuesta al cliente.
      // Un fallo aquí no debe impedir la creación del evento.
      addEventoToFestival(newEvento.festival, newEvento._id);
    }
    await newEvento.save();
    if (newEvento.user_creator.toString() !== "647e21d461cb4c9819bcea4e")
      await notificarNuevoEvento(newEvento);

    return res
      .status(200)
      .json({ message: "Evento creado con éxito", evento: newEvento });
  } catch (error) {
    error.message = "Erro ao crear evento";
    return next(error);
  }
};

//borra un evento de la BBDD
const deleteEvento = async (req, res, next) => {
  try {
    const { idEvento } = req.params;

    const deletedEvento = await Evento.findByIdAndDelete(idEvento);

    if (!deletedEvento) {
      return res.status(404).json({ message: "Evento no encontrado" });
    }

    return res.status(200).json(deletedEvento);
  } catch (error) {
    if (error.name === "ValidationError") {
      // Manejo de errores de validación
      return res
        .status(400)
        .json({ message: "Error de validación", error: error.message });
    } else if (error.name === "MongoError" && error.code === 11000) {
      // Manejo de errores de duplicados
      return res
        .status(400)
        .json({ message: "Error de duplicado", error: error.message });
    } else if (error.name === "CastError" && error.kind === "ObjectId") {
      // Manejo de errores de ID inválido
      return res.status(400).json({ message: "ID de evento inválido" });
    } else {
      // Manejo de otros errores de la base de datos
      return res
        .status(500)
        .json({ message: "Error de base de datos", error: error.message });
    }
  }
};

//actualiza un evento de la BBDD
const updateEvento = async (req, res, next) => {
  try {
    const { idEvento } = req.params;
    const eventoToUpdate = await Evento.findById(idEvento);
    if (!eventoToUpdate) {
      return res.status(404).json({ message: "Evento no encontrado" });
    }
    if (req.file) {
      if (eventoToUpdate.image) {
        deleteImg(eventoToUpdate.image);
      }
      req.body.image = req.file.path;
    }

    if (req.body.location === "") {
      req.body.location = undefined;
    }

    const camposActualizables = { ...req.body };
    delete camposActualizables.sentToUsers;
    const updatedEvento = await Evento.findByIdAndUpdate(
      idEvento,
      { $set: camposActualizables },
      { new: true, runValidators: true },
    );
    // If the event has been added to a festival, update the festival's events list
    if (updatedEvento.festival) {
      await addEventoToFestival(updatedEvento.festival, updatedEvento._id);
    }

    return res.status(200).json(updatedEvento);
  } catch (error) {
    return next(error);
  }
};
const sendEmailsCorreccion = async (usuarios, evento, mensaje, asunto) => {
  for (const usuario of usuarios) {
    await enviarCorreccionEvento(usuario, evento, mensaje, asunto);
    await new Promise((resolve) => setTimeout(resolve, 500)); // Esperar 500 ms entre cada envío
  }
};
// Envía un correo de corrección/aviso sobre un evento a todos los usuarios
// suscritos a nuevos eventos O a la newsletter (unión de ambas preferencias).
const sendCorreccion = async (req, res, next) => {
  try {
    const { mensaje, asunto, eventoId } = req.body;
    const evento = await Evento.findById(eventoId, "_id title").lean();
    const usuariosANotificar = await User.find(
      { $or: [{ newevent: true }, { newsletter: true }] },
      "email username",
    ).lean();

    await sendEmailsCorreccion(usuariosANotificar, evento, mensaje, asunto);
    return res.status(200).json({ message: "Correo enviado con éxito" });
  } catch (error) {
    return next(error);
  }
};

const runMigration = async (req, res, next) => {
  try {
    const migration = req.body?.migration;

    if (!eventoMigrationNames.includes(migration)) {
      return res.status(400).json({
        message: "Migración no válida",
        availableMigrations: eventoMigrationNames,
      });
    }

    const { result } = await runEventoMigration(migration);
    return res.status(200).json({ message: "Migración completada", result });
  } catch (error) {
    console.error("Error al ejecutar migración de eventos:", error);
    return next(error);
  }
};

const updateSiteField = async (req, res) => {
  return res.status(410).json({
    message: "Esta migración ya fue ejecutada y no está disponible",
  });
};

module.exports = {
  getAllEventos,
  getEventosDesdeHoy,
  updateSiteField,
  getEventosEntreFechas,
  getEventosParaCalendar,
  sendEventosSemanales,
  getEventoById,
  setEvento,
  updateEvento,
  deleteEvento,
  remindEvento,
  sendEventosSemanalesHandler,
  remindEventosHandler,
  sendEventosDiarios,
  sendEventosDiariosHandler,
  sendCorreccion,
  runMigration,
};
