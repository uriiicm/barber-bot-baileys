// index.js
// Bot de WhatsApp: Baileys + IA con Google Gemini + catálogo de imágenes
// + números excluidos + citas en Google Calendar con asignación automática
// de empleado (prioridad, horario laboral y hora de comida) + activación/horario
// general controlados desde una hoja de Google Sheets.
//
// INSTALACIÓN:
//   npm init -y
//   npm install @whiskeysockets/baileys qrcode-terminal pino dotenv googleapis
//
// ARCHIVOS NECESARIOS (en la misma carpeta que index.js):
//   .env
//   contexto.txt
//   productos.json          (opcional, catálogo de imágenes)
//   excluidos.json
//   google-credentials.json
//   imagenes/
//
// .env necesario:
//   GEMINI_API_KEY=tu_api_key_de_gemini
//   CALENDAR_TIMEZONE=America/Mexico_City
//   DURACION_CITA_MIN=45
//   GOOGLE_SHEET_ID=id_de_tu_hoja_de_calculo
//   GOOGLE_SHEET_RANGE=Empleados!A1:F
//   GOOGLE_CONFIG_RANGE=Configuracion!A1:B20
//
// HOJA "Empleados" (columnas A-F):
//   Nombre | Prioridad | ID_Calendario | Hora_inicio | Hora_fin | Hora_comida
//
// HOJA "Configuracion" (columnas A-B, clave/valor):
//   Activo          | SI
//   Horario_inicio  | 09:00
//   Horario_fin     | 21:00

import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  Browsers,
} from '@whiskeysockets/baileys';
import qrcode from 'qrcode-terminal';
import pino from 'pino';
import fs from 'fs/promises';
import { google } from 'googleapis';
import 'dotenv/config';

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = 'gemini-3.5-flash';
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

const CONTEXT_FILE = './contexto.txt';
const PRODUCTS_FILE = './productos.json';
const EXCLUDED_FILE = './excluidos.json';
const GOOGLE_CREDENTIALS_FILE = './google-credentials.json';

const CALENDAR_TIMEZONE = process.env.CALENDAR_TIMEZONE || 'America/Mexico_City';
const DURACION_CITA_MIN = Number(process.env.DURACION_CITA_MIN || 45);
const SHEET_ID = process.env.GOOGLE_SHEET_ID;
const SHEET_RANGE = process.env.GOOGLE_SHEET_RANGE || 'Empleados!A1:Z1000';
const CONFIG_SHEET_RANGE = process.env.GOOGLE_CONFIG_RANGE || 'Configuracion!A1:B20';

const MIN_DELAY_MS = 3000;
const MAX_DELAY_MS = 9000;
const MENU_KEYWORDS = ['menu', 'menú', 'catalogo', 'catálogo', 'que servicios', 'qué servicios', 'lista de servicios'];

const historyByChat = new Map();
const MAX_HISTORY = 12;

const googleAuth = new google.auth.GoogleAuth({
  keyFile: GOOGLE_CREDENTIALS_FILE,
  scopes: [
    'https://www.googleapis.com/auth/calendar',
    'https://www.googleapis.com/auth/spreadsheets.readonly',
  ],
});

// ---------- Archivos de configuración locales ----------
async function loadContext() {
  try {
    return (await fs.readFile(CONTEXT_FILE, 'utf-8')).trim();
  } catch {
    return '';
  }
}

async function loadProducts() {
  try {
    return JSON.parse(await fs.readFile(PRODUCTS_FILE, 'utf-8'));
  } catch {
    return [];
  }
}

async function loadExcluded() {
  try {
    const list = JSON.parse(await fs.readFile(EXCLUDED_FILE, 'utf-8'));
    return list.map((n) => n.replace(/\D/g, ''));
  } catch {
    return [];
  }
}

function isExcluded(numero, excludedNumbers) {
  // México agrega un "1" extra después del "52" en algunos JIDs; comparamos ambas variantes
  const sinUno = numero.startsWith('521') ? '52' + numero.slice(3) : numero;
  const conUno = numero.startsWith('52') && !numero.startsWith('521') ? '521' + numero.slice(2) : numero;
  return excludedNumbers.includes(numero) || excludedNumbers.includes(sinUno) || excludedNumbers.includes(conUno);
}

function normalize(text) {
  return text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

function findRequestedProducts(text, products) {
  const normText = normalize(text);
  return products.filter((p) => (p.palabras_clave || []).some((kw) => normText.includes(normalize(kw))));
}

function isMenuRequest(text) {
  const normText = normalize(text);
  return MENU_KEYWORDS.some((kw) => normText.includes(normalize(kw)));
}

function randomDelay(min = MIN_DELAY_MS, max = MAX_DELAY_MS) {
  const ms = Math.floor(Math.random() * (max - min + 1)) + min;
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------- Utilidades de fecha/hora ----------
function addMinutes(fecha, hora, minutos) {
  const [h, m] = hora.split(':').map(Number);
  const base = new Date(`${fecha}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`);
  base.setMinutes(base.getMinutes() + minutos);
  const yyyy = base.getFullYear();
  const mm = String(base.getMonth() + 1).padStart(2, '0');
  const dd = String(base.getDate()).padStart(2, '0');
  const hh = String(base.getHours()).padStart(2, '0');
  const mi = String(base.getMinutes()).padStart(2, '0');
  return { fecha: `${yyyy}-${mm}-${dd}`, hora: `${hh}:${mi}` };
}

function getOffsetString(timeZone, dateObj) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const parts = dtf.formatToParts(dateObj).reduce((acc, p) => {
    if (p.type !== 'literal') acc[p.type] = p.value;
    return acc;
  }, {});
  const asUTC = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  const offsetMin = Math.round((asUTC - dateObj.getTime()) / 60000);
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mi = String(abs % 60).padStart(2, '0');
  return `${sign}${hh}:${mi}`;
}

function toRFC3339(fecha, hora, timeZone) {
  const naive = new Date(`${fecha}T${hora}:00Z`);
  const offset = getOffsetString(timeZone, naive);
  return `${fecha}T${hora}:00${offset}`;
}

function horaToMinutos(hora) {
  const [h, m] = hora.split(':').map(Number);
  return h * 60 + m;
}

function minutosToHora(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function dentroDeHorario(hora, horaInicio, horaFin) {
  const minutos = horaToMinutos(hora);
  return minutos >= horaToMinutos(horaInicio) && minutos <= horaToMinutos(horaFin);
}

function horaActualEnZona(timeZone) {
  const dtf = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
  return dtf.format(new Date());
}

function parseRangoComida(rango) {
  if (!rango) return null;
  const [inicio, fin] = rango.split('-').map((s) => s.trim());
  if (!inicio || !fin) return null;
  return { inicio, fin };
}

// ---------- Google Sheets: empleados ----------
// Lee las columnas por NOMBRE de encabezado (fila 1), no por posición,
// así no importa el orden de las columnas en tu hoja.
async function loadEmployees() {
  console.log("SHEET_ID",SHEET_ID);
  
  if (!SHEET_ID) return [];
  const sheets = google.sheets({ version: 'v4', auth: googleAuth });
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: SHEET_RANGE });
  const rows = res.data.values || [];
  if (rows.length < 2) return [];

  const headers = rows[0].map((h) => (h || '').trim().toLowerCase());
  const col = (nombreColumna) => headers.indexOf(nombreColumna);

  const iNombre = col('nombre');
  const iPrioridad = col('prioridad');
  const iCalendario = col('id_calendario');
  const iInicio = col('hora_inicio');
  const iFin = col('hora_fin');
  const iComida = col('hora_comida');

  return rows
    .slice(1)
    .filter((r) => r[iNombre] && r[iCalendario])
    .map((r) => ({
      nombre: r[iNombre],
      prioridad: Number(r[iPrioridad] || 99),
      calendarId: r[iCalendario],
      horaInicio: r[iInicio] || '00:00',
      horaFin: r[iFin] || '23:59',
      comida: parseRangoComida(r[iComida]),
    }))
    .sort((a, b) => a.prioridad - b.prioridad);
}

// ---------- Google Sheets: configuración general ----------
async function loadConfig() {
  if (!SHEET_ID) return {};
  try {
    const sheets = google.sheets({ version: 'v4', auth: googleAuth });
    const res = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: CONFIG_SHEET_RANGE });
    const rows = res.data.values || [];
    const config = {};
    for (const [clave, valor] of rows) {
      if (clave) config[clave.trim().toLowerCase()] = (valor || '').trim();
    }
    return config;
  } catch (err) {
    console.error('No se pudo leer la hoja de Configuración:', err.message);
    return {};
  }
}

function botEstaActivo(config) {
  const valor = (config.activo || 'si').toLowerCase();
  return ['si', 'sí', 'true', '1', 'on'].includes(valor);
}

function dentroDeHorarioNegocio(config) {
  const inicio = config.horario_inicio;
  const fin = config.horario_fin;
  if (!inicio || !fin) return true;
  const horaActual = horaActualEnZona(CALENDAR_TIMEZONE);
  return dentroDeHorario(horaActual, inicio, fin);
}

// ---------- Google Calendar: disponibilidad y creación de citas ----------
async function empleadoLibre(calendarId, fecha, hora) {
  const calendar = google.calendar({ version: 'v3', auth: googleAuth });
  const finObj = addMinutes(fecha, hora, DURACION_CITA_MIN);

  const timeMin = toRFC3339(fecha, hora, CALENDAR_TIMEZONE);
  const timeMax = toRFC3339(finObj.fecha, finObj.hora, CALENDAR_TIMEZONE);

  const res = await calendar.freebusy.query({
    requestBody: { timeMin, timeMax, items: [{ id: calendarId }] },
  });

  console.log('Consultando:', timeMin, '-', timeMax);
  console.log('Respuesta completa:', JSON.stringify(res.data, null, 2));

  const ocupado = res.data.calendars?.[calendarId]?.busy || [];
  return ocupado.length === 0;
}

async function asignarEmpleadoDisponible(fecha, hora) {
  const empleados = await loadEmployees();
  let algunoEnComida = false;
console.log("empleados",empleados);

  for (const emp of empleados) {
    if (!dentroDeHorario(hora, emp.horaInicio, emp.horaFin)) continue;

    if (emp.comida && dentroDeHorario(hora, emp.comida.inicio, emp.comida.fin)) {
      algunoEnComida = true;
      continue;
    }

    try {
      const libre = await empleadoLibre(emp.calendarId, fecha, hora);
      if (libre) return { empleado: emp, motivo: null };
    } catch (err) {
      console.error(`No se pudo consultar el calendario de ${emp.nombre}:`, err.message);
    }
  }

  return { empleado: null, motivo: algunoEnComida ? 'comida' : 'ocupado' };
}

async function buscarHorarioCercano(fecha, horaSolicitada) {
  const base = horaToMinutos(horaSolicitada);
  const paso = 30;
  const maxSaltos = 6;

  for (let i = 1; i <= maxSaltos; i++) {
    for (const delta of [i * paso, -i * paso]) {
      const candidatoMin = base + delta;
      if (candidatoMin < 0 || candidatoMin >= 24 * 60) continue;
      const candidatoHora = minutosToHora(candidatoMin);
      const resultado = await asignarEmpleadoDisponible(fecha, candidatoHora);
      if (resultado.empleado) return candidatoHora;
    }
  }
  return null;
}

async function crearCitaEnCalendario({ nombre_cliente, servicio, fecha, hora, calendarId }) {
  const calendar = google.calendar({ version: 'v3', auth: googleAuth });
  const fin = addMinutes(fecha, hora, DURACION_CITA_MIN);

  const event = {
    summary: `${servicio} - ${nombre_cliente}`,
    description: 'Cita agendada automáticamente vía WhatsApp.',
    start: { dateTime: `${fecha}T${hora}:00`, timeZone: CALENDAR_TIMEZONE },
    end: { dateTime: `${fin.fecha}T${fin.hora}:00`, timeZone: CALENDAR_TIMEZONE },
  };

  const res = await calendar.events.insert({ calendarId, requestBody: event });
  return res.data;
}

// ---------- IA (Gemini) con function calling para agendar citas ----------
const GEMINI_TOOLS = [
  {
    functionDeclarations: [
      {
        name: 'agendar_cita',
        description:
          'Agenda una cita. Solo úsala cuando el cliente ya confirmó nombre, servicio, fecha y hora exactos.',
        parameters: {
          type: 'OBJECT',
          properties: {
            nombre_cliente: { type: 'STRING', description: 'Nombre del cliente' },
            servicio: { type: 'STRING', description: 'Servicio solicitado, ej. corte de cabello, barba' },
            fecha: { type: 'STRING', description: 'Fecha de la cita en formato YYYY-MM-DD' },
            hora: { type: 'STRING', description: 'Hora de la cita en formato 24h HH:MM' },
          },
          required: ['nombre_cliente', 'servicio', 'fecha', 'hora'],
        },
      },
    ],
  },
];

function buildSystemPrompt(contextText, products) {
  const hoy = new Date().toISOString().slice(0, 10);
  const productList = products.length
    ? products.map((p) => `- ${p.nombre} (${p.precio || 'precio no especificado'})`).join('\n')
    : '(sin servicios/productos configurados)';

  return [
    `Hoy es ${hoy} (formato YYYY-MM-DD). Úsalo para calcular fechas relativas como "mañana" o "el viernes".`,
    'Eres un asistente de WhatsApp. Responde en español, de forma breve, natural y amable.',
    'Usa SOLO la información de "CONTEXTO" para responder sobre el negocio.',
    'Si el cliente quiere agendar una cita, pregúntale lo que falte (nombre, servicio, fecha y hora) de forma natural, uno o dos datos a la vez. No menciones nombres de empleados, eso lo asigna el sistema automáticamente.',
    'Si el cliente no menciona un día, asume que la cita es para hoy. Si menciona un día de la semana sin fecha exacta (ej. "el viernes"), calcula la próxima fecha de ese día a partir de hoy.',
    'Cuando ya tengas los 4 datos confirmados, llama a la función agendar_cita. No la llames si falta algún dato.',
    'Si el sistema responde que no hay disponibilidad a esa hora, pide amablemente otro horario.',
    '--- CONTEXTO ---',
    contextText || '(sin contexto configurado)',
    '--- SERVICIOS DISPONIBLES ---',
    productList,
    '--- FIN ---',
  ].join('\n');
}

// Convierte nuestro historial interno (role: 'user' | 'assistant') al formato de Gemini (role: 'user' | 'model')
function toGeminiContents(history) {
  return history.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }],
  }));
}

async function getAIResponse(chatId, userText, contextText, products) {
  const history = historyByChat.get(chatId) || [];
  history.push({ role: 'user', content: userText });

  const body = {
    systemInstruction: { parts: [{ text: buildSystemPrompt(contextText, products) }] },
    contents: toGeminiContents(history.slice(-MAX_HISTORY)),
    tools: GEMINI_TOOLS,
    generationConfig: { temperature: 0.5, maxOutputTokens: 1024, thinkingConfig: { thinkingBudget: 0 } },
  };

  const res = await fetch(GEMINI_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    console.error('Error de Gemini:', res.status, await res.text());
    return 'Tuve un problema para pensar la respuesta, intenta de nuevo en un momento 🙏';
  }

  const data = await res.json();
  const parts = data.candidates?.[0]?.content?.parts || [];
  const functionCallPart = parts.find((p) => p.functionCall);
  let reply;

  if (functionCallPart?.functionCall?.name === 'agendar_cita') {
    const args = functionCallPart.functionCall.args || {};

    try {
      console.log("args fecha y hora: ",args);
      
      const resultado = await asignarEmpleadoDisponible(args.fecha, args.hora);
      console.log("resultado: ",resultado);

      if (!resultado.empleado) {
        const horaCercana = await buscarHorarioCercano(args.fecha, args.hora);

        if (resultado.motivo === 'comida') {
          reply = horaCercana
            ? `A las ${args.hora} es nuestro horario de comida, no podemos agendar en ese rango. Pero sí tengo disponible a las ${horaCercana} ese mismo día, ¿te agendo a esa hora?`
            : `A las ${args.hora} es horario de comida y no encontré otro espacio cercano ese día. ¿Quieres intentar otro día?`;
        } else {
          reply = horaCercana
            ? `Lo siento, a las ${args.hora} no tenemos espacio, pero sí tengo disponible a las ${horaCercana} ese mismo día. ¿Te agendo a esa hora?`
            : `Lo siento, no tenemos espacio disponible el ${args.fecha} cerca de las ${args.hora}. ¿Quieres intentar otro día?`;
        }
      } else {
        await crearCitaEnCalendario({ ...args, calendarId: resultado.empleado.calendarId });
        reply = `¡Listo, ${args.nombre_cliente}! Tu cita de "${args.servicio}" quedó agendada el ${args.fecha} a las ${args.hora} con ${resultado.empleado.nombre}. Te esperamos 💈`;
      }
    } catch (err) {
      console.error('Error agendando cita:', err.message);
      reply = 'Tuve un problema agendando tu cita, ¿puedes confirmarme otra vez la fecha y hora?';
    }
  } else {
    const textPart = parts.find((p) => p.text);
    reply = textPart?.text?.trim() || 'No supe qué responder 😅';
  }

  history.push({ role: 'assistant', content: reply });
  historyByChat.set(chatId, history.slice(-MAX_HISTORY));
  return reply;
}

async function sendProductImage(sock, chatId, product) {
  try {
    await sock.sendMessage(chatId, { image: { url: product.imagen }, caption: `${product.nombre}${product.precio ? ` - ${product.precio}` : ''}` });
  } catch (err) {
    console.error(`No se pudo enviar la imagen de ${product.nombre}:`, err.message);
  }
}

// ---------- Conexión a WhatsApp ----------
async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState('auth_info_baileys');
  const sock = makeWASocket({ auth: state, browser: Browsers.ubuntu('Bot IA'), logger: pino({ level: 'silent' }) });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      console.log('Escanea este QR con WhatsApp (Dispositivos vinculados):');
      qrcode.generate(qr, { small: true });
    }
    if (connection === 'close') {
      const shouldReconnect = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
      console.log('Conexión cerrada. Reconectando:', shouldReconnect);
      if (shouldReconnect) startBot();
    } else if (connection === 'open') {
      console.log('✅ Bot conectado a WhatsApp');
    }
  });

  sock.ev.on('messages.upsert', async ({ messages }) => {
    const msg = messages[0];
    if (!msg.message || msg.key.fromMe) return;

    const chatId = msg.key.remoteJid;
    if (chatId.endsWith('@g.us')) return;

    const config = await loadConfig();
    if (!botEstaActivo(config)) {
      console.log('⏸️ Bot desactivado desde la hoja de Configuración, mensaje ignorado.');
      return;
    }

    const excludedNumbers = await loadExcluded();
    // Si WhatsApp usa un identificador @lid (anónimo), remoteJidAlt trae el número real cuando está disponible
    const numeroReal = (msg.key.remoteJidAlt || chatId).split('@')[0].replace(/\D/g, '');
    if (isExcluded(numeroReal, excludedNumbers)) {
      console.log(`🚫 Mensaje de ${chatId} ignorado (número excluido)`);
      return;
    }

    const text =
      msg.message.conversation || msg.message.extendedTextMessage?.text || msg.message.imageMessage?.caption || '';
    if (!text) return;

    console.log(`📩 ${chatId}: ${text}`);

    try {
      if (!dentroDeHorarioNegocio(config)) {
        await randomDelay(1000, 3000);
        await sock.sendMessage(chatId, {
          text: `Por el momento estamos fuera de horario de atención (${config.horario_inicio} - ${config.horario_fin}). Te responderemos en cuanto abramos 🙏`,
        });
        return;
      }

      const [contextText, products] = await Promise.all([loadContext(), loadProducts()]);

      await randomDelay();
      await sock.sendPresenceUpdate('composing', chatId);

      if (isMenuRequest(text) && products.length) {
        await sock.sendMessage(chatId, { text: 'Claro, aquí tienes 👇' });
        for (const product of products) {
          await sendProductImage(sock, chatId, product);
          await new Promise((r) => setTimeout(r, 800));
        }
      } else {
        const requested = findRequestedProducts(text, products);
        for (const product of requested) {
          await sendProductImage(sock, chatId, product);
          await new Promise((r) => setTimeout(r, 800));
        }
      }

      const reply = await getAIResponse(chatId, text, contextText, products);
      const typingTime = Math.min(4000, reply.length * 30);
      await new Promise((r) => setTimeout(r, typingTime));
      await sock.sendMessage(chatId, { text: reply });

      console.log(`🤖 Respuesta enviada a ${chatId}`);
    } catch (err) {
      console.error('Error procesando mensaje:', err);
      await sock.sendMessage(chatId, { text: 'Ocurrió un error procesando tu mensaje 😕' });
    }
  });
}

startBot();