import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { getSessionFromRequest } from "@/lib/auth";
import { sendEmail } from "@/lib/email";
import { collectManagerEmails, findFacultyManagers } from "@/lib/qualityManagers";
import { buildAlertTemplate } from "@/templates/templates.js";
import {
  DELIVERY_FIRST_REMINDER_MONTHS,
  DELIVERY_REMINDER_MONTHS,
  monthsLabel,
  remainingMonthsPhrase,
} from "@/lib/alertSchedule";

type AlertType = "rrc" | "aac";
type AlertKind = "inicio" | "recordatorio" | "entrega";

type SendAlertPayload = {
  programId: string;
  alertType: AlertType;
  alertKind: AlertKind;
  manualOnly?: boolean;
  // Devuelve el correo ya armado sin enviarlo ni registrarlo, para revisarlo
  // antes de confirmar el envio.
  preview?: boolean;
};

type ProgramRow = {
  id: string;
  program: string | null;
  faculty: string | null;
  snies: string | null;
  program_coordinator: string | null;
  program_coordinator_email: string | null;
  rc_end: string | null;
  rc_siga: string | null;
  aac_end: string | null;
  aac_cgcai_delivery: string | null;
};

const ALERT_TYPE_LABELS: Record<AlertType, string> = {
  rrc: "Registro Calificado",
  aac: "Acreditación",
};

const ALERT_KIND_LABELS: Record<AlertKind, string> = {
  inicio: "Inicio de renovación",
  recordatorio: "Recordatorio previo a entrega",
  entrega: "Recordatorio de entrega",
};

// Nombre del tramite: fila "Tramite" de la tabla y final del titular.
const PROCESS_NAMES: Record<AlertType, string> = {
  rrc: "Renovación de Registro Calificado",
  aac: "Renovación de Acreditación en Alta Calidad",
};

// Texto de las plantillas v4 (Plantillas_Registro_Calificado-v4.pdf y
// Plantillas_Acreditacion_Alta_Calidad-v4.pdf). Los fragmentos entre ** salen
// en negrita en el recuadro "Aviso importante".
const ALERT_INTRO_TEXT =
  "Este es un sistema de seguimiento del Centro de Gestión de la Calidad y la Acreditación Institucional (CGCAI) diseñado para informar de manera oportuna sobre los tiempos clave de su programa y facilitar la planificación y el cumplimiento exitoso de sus trámites ante el Ministerio de Educación Nacional.";

const NOTICE_TITLE = "Aviso importante sobre esta notificación";
const NOTICE_LEAD =
  "Es un recordatorio automático programado según el calendario institucional. Por favor **haga caso omiso a este mensaje** si su programa";

// El mismo aviso va en los 6 correos (RC y AAC, todas las etapas).
const ALERT_NOTICE = {
  text: `${NOTICE_LEAD} se encuentra en alguno de estos casos:`,
  items: [
    "**Documentación entregada:** Su programa **ya entregó formalmente la documentación completa** al CGCAI.",
    "**Exención por Alta Calidad:** Su programa cuenta con **Acreditación en Alta Calidad vigente o inició su renovación** dentro de los tiempos establecidos.",
  ],
};

type AlertStageContext = {
  processName: string;
};

type AlertStage = {
  /** Etiqueta del pill del encabezado, sin el prefijo "Recordatorio de seguimiento | ". */
  badge: string;
  /** Titular blanco del encabezado. */
  title: (context: AlertStageContext) => string;
  /** Valor de la fila "Hito de Seguimiento" de la tabla. */
  stageLabel: string;
  /** Bloque "¿Qué debe hacer el programa?", distinto para RC y AAC. */
  instructions: Record<AlertType, string>;
  /** Cada alerta usa su propio degradado y escala de titular. */
  gradientFrom: string;
  gradientTo: string;
  titleSize: number;
  headerPadding: string;
};

// Una entrada por etapa: lo único que cambia entre alertas es el contenido de
// estos campos. La estructura visual (tabla, información importante, contacto,
// pie) es común y vive en buildAlertTemplate.
const ALERT_STAGES: Record<AlertKind, AlertStage> = {
  inicio: {
    badge: "Inicio de proceso",
    title: ({ processName }) => `Inicio de trámite: ${processName}`,
    stageLabel: "Apertura de cronograma institucional",
    instructions: {
      rrc: "En esta etapa, el programa debe organizar su equipo de trabajo, revisar las condiciones de calidad vigentes establecidas por el Ministerio de Educación Nacional y planificar la recolección de evidencias para entregar la documentación al CGCAI antes de la fecha límite establecida.",
      aac: "En esta etapa, el programa debe conformar o activar su equipo de autoevaluación, revisar los lineamientos vigentes del Consejo Nacional de Acreditación (CNA) y estructurar su plan de trabajo para cumplir con la entrega oportuna al CGCAI antes de la fecha límite establecida.",
    },
    gradientFrom: "#f15a3c",
    gradientTo: "#f5a623",
    titleSize: 27,
    headerPadding: "30px 28px 34px",
  },
  recordatorio: {
    // Alerta preventiva: enfatiza revisar el avance, completar y organizar.
    badge: `${monthsLabel(DELIVERY_FIRST_REMINDER_MONTHS)} para la fecha límite`,
    title: ({ processName }) =>
      `${remainingMonthsPhrase(DELIVERY_FIRST_REMINDER_MONTHS)} para entregar documentación: ${processName}`,
    stageLabel: `Recordatorio preventivo (${monthsLabel(DELIVERY_FIRST_REMINDER_MONTHS)} antes de entrega interna)`,
    instructions: {
      rrc: "En esta etapa, el programa debe verificar el avance de su autoevaluación, completar los soportes requeridos y organizar la documentación para entregarla al CGCAI antes de la fecha límite establecida, permitiendo su revisión y posterior trámite ante el Ministerio de Educación Nacional.",
      aac: "En esta etapa, el programa debe verificar el avance de su autoevaluación, completar los soportes requeridos y organizar la documentación para entregarla al CGCAI antes de la fecha límite establecida, permitiendo su revisión institucional y posterior trámite ante el Consejo Nacional de Acreditación (CNA) y el Ministerio de Educación Nacional.",
    },
    gradientFrom: "#ff6a00",
    gradientTo: "#ffa800",
    titleSize: 29,
    headerPadding: "34px 28px 38px",
  },
  entrega: {
    // Alerta final: enfatiza finalizar, verificar y entregar.
    badge: `${monthsLabel(DELIVERY_REMINDER_MONTHS)} para la fecha límite`,
    title: ({ processName }) => `Último mes para entregar documentación: ${processName}`,
    stageLabel: `Cierre de entrega interna (${monthsLabel(DELIVERY_REMINDER_MONTHS)} antes de fecha límite)`,
    instructions: {
      rrc: "En esta etapa final de preparación interna, el programa debe finalizar el documento maestro junto con todos los soportes exigidos y entregar la documentación completa al CGCAI antes de la fecha límite establecida, asegurando su revisión y radicación oportuna ante el Ministerio de Educación Nacional.",
      aac: "En esta etapa final de preparación interna, el programa debe consolidar el informe de autoevaluación junto con la totalidad de sus anexos y radicar la documentación completa ante el CGCAI antes de la fecha límite establecida, garantizando los tiempos de revisión y presentación oportuna ante el CNA y el Ministerio de Educación Nacional.",
    },
    gradientFrom: "#f57c00",
    gradientTo: "#ffb300",
    titleSize: 29,
    headerPadding: "34px 28px 38px",
  },
};

const FOOTER_TITLE = "Centro de Gestión de la Calidad y la Acreditación Institucional (CGCAI)";
const FOOTER_TEXT = "Este mensaje fue generado automáticamente por el sistema institucional de seguimiento académico.";

const CONTACT_EMAIL = process.env.ALERTS_CONTACT_EMAIL?.trim() || "acredigral@unicauca.edu.co";

function getAdminClient() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error("Missing Supabase environment variables for admin updates.");
  }

  return createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false } });
}

function parseCoordinatorEmails(value: string | null): string[] {
  if (!value) return [];
  return value
    .split(/[;\n,]+/)
    .map((email) => email.trim())
    .filter((email) => email.length > 0);
}

// Gestores de calidad activos de la facultad del programa. Se nombran todos y
// se copia a todos sus correos institucionales; el personal se guarda en el
// directorio como dato de contacto, no como canal de notificacion. Si la tabla
// todavia no existe o la consulta falla, la alerta se envia igual sin copia: el
// correo al coordinador es lo que no puede perderse.
async function loadFacultyManagers(
  client: ReturnType<typeof getAdminClient>,
  faculty: string | null,
): Promise<{ names: string[]; emails: string[] }> {
  const { data, error } = await client
    .from("gestores_calidad")
    .select("faculty, full_name, institutional_email")
    .eq("is_active", true);

  if (error) {
    console.error("No se pudieron cargar los gestores de calidad:", error.message);
    return { names: [], emails: [] };
  }

  const managers = findFacultyManagers(data ?? [], faculty);
  const names = managers
    .map((manager) => manager.full_name?.trim() ?? "")
    .filter((name) => name.length > 0);

  return { names, emails: collectManagerEmails(managers) };
}

// Las fechas se guardan como "YYYY-MM-DD" sin hora. Al pasarlas por new Date()
// se interpretan como medianoche UTC y toLocaleDateString las convierte a la
// zona del servidor: en Colombia (UTC-5) eso restaba un dia y el correo anunciaba
// una fecha limite anterior a la registrada. Se formatea a partir del texto para
// que el resultado no dependa de la zona horaria donde corra la aplicacion.
function formatDate(value: string | null): string {
  if (!value) return "-";
  const match = String(value).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return "-";
  return `${match[3]}/${match[2]}/${match[1]}`;
}

function isValidAlertType(value: string): value is AlertType {
  return value === "rrc" || value === "aac";
}

function isValidAlertKind(value: string): value is AlertKind {
  return value === "inicio" || value === "recordatorio" || value === "entrega";
}

type AlertHistoryRow = {
  id: string;
  program_id: string;
  alert_type: string;
  alert_kind: string;
  cycle_date: string | null;
  sent_at: string;
  actor_username: string | null;
  recipients: string[] | null;
};

type EmailAuditRow = {
  source: string | null;
  recipients: string[] | null;
  created_at: string;
};

// Margen entre el correo y su fila del historial: se escriben una detras de la
// otra, asi que basta con unos minutos para emparejarlas sin riesgo de cruzar
// dos envios distintos.
const AUDIT_MATCH_WINDOW_MS = 5 * 60 * 1000;

/**
 * Auditoria de los correos de alerta que si salieron, agrupada por el "source"
 * con el que los registra sendEmail ("alerta-<tipo>-<etapa>").
 */
async function loadSentAlertEmails(
  client: ReturnType<typeof getAdminClient>,
): Promise<Map<string, { time: number; recipients: Set<string> }[]> | null> {
  const { data, error } = await client
    .from("notifications_email_audit")
    .select("source, recipients, created_at")
    .eq("status", "sent")
    .like("source", "alerta-%");

  // Sin auditoria no se puede afirmar nada: se devuelve null para que el
  // historial salga con el envio "sin verificar" en vez de darlo por no enviado.
  if (error) {
    console.error("No se pudo cargar la auditoría de correos de alerta:", error.message);
    return null;
  }

  const grouped = new Map<string, { time: number; recipients: Set<string> }[]>();

  for (const row of (data ?? []) as EmailAuditRow[]) {
    const source = row.source?.trim();
    if (!source) continue;

    const time = new Date(row.created_at).getTime();
    if (Number.isNaN(time)) continue;

    const entry = {
      time,
      recipients: new Set((row.recipients ?? []).map((email) => email.trim().toLowerCase())),
    };

    const bucket = grouped.get(source);
    if (bucket) bucket.push(entry);
    else grouped.set(source, [entry]);
  }

  return grouped;
}

/**
 * Decide si una alerta del historial salio realmente por correo.
 *
 * Enviar la alerta y marcarla como enviada guardan la misma fila, asi que la
 * diferencia se resuelve con la auditoria de correos: si en ese mismo momento
 * quedo registrado un correo de esa alerta hacia alguno de esos destinatarios,
 * la alerta se envio; si no, se marco a mano.
 */
function wasEmailSent(
  row: AlertHistoryRow,
  sentEmails: Map<string, { time: number; recipients: Set<string> }[]>,
): boolean {
  const candidates = sentEmails.get(`alerta-${row.alert_type}-${row.alert_kind}`);
  if (!candidates || candidates.length === 0) return false;

  const sentAt = new Date(row.sent_at).getTime();
  if (Number.isNaN(sentAt)) return false;

  const recipients = (row.recipients ?? []).map((email) => email.trim().toLowerCase());
  if (recipients.length === 0) return false;

  return candidates.some(
    (candidate) =>
      Math.abs(candidate.time - sentAt) <= AUDIT_MATCH_WINDOW_MS &&
      recipients.some((email) => candidate.recipients.has(email)),
  );
}

export async function GET() {
  try {
    const client = getAdminClient();
    const { data, error } = await client
      .from("notifications_alertas_envios")
      .select("id, program_id, alert_type, alert_kind, cycle_date, sent_at, actor_username, recipients")
      .order("sent_at", { ascending: false });

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const rows = (data ?? []) as AlertHistoryRow[];
    const sentEmails = await loadSentAlertEmails(client);

    // email_sent no se guarda: se deduce aqui cruzando el historial con la
    // auditoria de correos, para que las estadisticas puedan separar las
    // alertas enviadas de las marcadas sin necesidad de tocar la tabla.
    return NextResponse.json({
      data: rows.map((row) => ({
        ...row,
        email_sent: sentEmails ? wasEmailSent(row, sentEmails) : null,
      })),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown alert history error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const session = await getSessionFromRequest(request);
    if (!session) {
      return NextResponse.json({ error: "Sesión no válida o expirada." }, { status: 401 });
    }
    if (session.role === "visualizador") {
      return NextResponse.json({ error: "Tu rol no permite enviar correos." }, { status: 403 });
    }

    const payload = (await request.json()) as SendAlertPayload;
    if (!payload.programId || !isValidAlertType(payload.alertType) || !isValidAlertKind(payload.alertKind)) {
      return NextResponse.json({ error: "Datos de alerta inválidos." }, { status: 400 });
    }

    const client = getAdminClient();
    const { data: program, error } = await client
      .from("consolidado_programas")
      .select(
        "id, program, faculty, snies, program_coordinator, program_coordinator_email, rc_end, rc_siga, aac_end, aac_cgcai_delivery",
      )
      .eq("id", payload.programId)
      .single();

    if (error || !program) {
      return NextResponse.json({ error: error?.message ?? "Programa no encontrado." }, { status: 404 });
    }

    const record = program as ProgramRow;
    const recipients = parseCoordinatorEmails(record.program_coordinator_email ?? null);
    if (!payload.manualOnly && recipients.length === 0) {
      return NextResponse.json({ error: "El programa no tiene correo de coordinador." }, { status: 400 });
    }

    // El gestor de calidad de la facultad acompana el proceso, asi que recibe
    // copia de la alerta. Se descartan los correos que ya estan en el
    // destinatario principal para no duplicar el envio.
    const managers = await loadFacultyManagers(client, record.faculty ?? null);
    const ccRecipients = managers.emails.filter(
      (email) => !recipients.some((item) => item.toLowerCase() === email.toLowerCase()),
    );

    const alertTypeLabel = ALERT_TYPE_LABELS[payload.alertType];
    const alertKindLabel = ALERT_KIND_LABELS[payload.alertKind];
    const programName = record.program ?? "Programa";
    const subject = `${alertKindLabel} - ${alertTypeLabel} - ${programName}`;

    const expirationDate = payload.alertType === "rrc" ? record.rc_end : record.aac_end;
    const deliveryDate = payload.alertType === "rrc" ? record.rc_siga : record.aac_cgcai_delivery;

    const stage = ALERT_STAGES[payload.alertKind];
    const processName = PROCESS_NAMES[payload.alertType];
    const coordinatorName = record.program_coordinator?.trim() || "";
    // El saludo es generico a proposito: el nombre del coordinador se muestra
    // dentro de la tabla "Informacion del proceso", no en el encabezado.
    const recipientName = "Estimado(a) Coordinador(a) de Programa";

    const alertTitle = stage.title({ processName });
    const explanation = ALERT_INTRO_TEXT;
    const notice = ALERT_NOTICE;
    const instructions = stage.instructions[payload.alertType];
    const contactText =
      "Para resolver inquietudes o realizar el envío de la información correspondiente al proceso, puede escribir al correo electrónico";

    const details = [
      { label: "Programa Académico", value: programName },
      { label: "Código SNIES", value: record.snies?.trim() || "-" },
      { label: "Trámite", value: processName },
      { label: "Hito de Seguimiento", value: stage.stageLabel },
      { label: "Fecha límite entrega al CGCAI", value: formatDate(deliveryDate) },
      { label: "Vencimiento acto administrativo", value: formatDate(expirationDate) },
      { label: "Coordinador(a)", value: coordinatorName || "-" },
      // La fila del gestor solo aparece cuando la facultad tiene alguno
      // asignado, para que el correo no muestre un campo vacio. Si hay varios,
      // se nombran todos.
      ...(managers.names.length > 0
        ? [
            {
              label: managers.names.length > 1 ? "Gestores de calidad" : "Gestor(a) de calidad",
              value: managers.names.join("; "),
            },
          ]
        : []),
    ];

    const plainText = [
      `${recipientName}:`,
      "",
      explanation,
      "",
      NOTICE_TITLE,
      notice.text.replace(/\*\*/g, ""),
      ...notice.items.map((item) => `- ${item.replace(/\*\*/g, "")}`),
      "",
      "Información del proceso",
      ...details.map((item) => `${item.label}: ${item.value}`),
      "",
      "¿Qué debe hacer el programa?",
      instructions,
      "",
      `${contactText} ${CONTACT_EMAIL}.`,
      "",
      FOOTER_TITLE,
      FOOTER_TEXT,
    ].join("\n");

    const html = buildAlertTemplate({
      alertBadge: `Recordatorio de seguimiento | ${stage.badge}`,
      title: alertTitle,
      programName,
      recipientName,
      introText: explanation,
      noticeTitle: NOTICE_TITLE,
      noticeText: notice.text,
      noticeItems: notice.items,
      detailsTitle: "Información del proceso",
      details,
      actionTitle: "¿Qué debe hacer el programa?",
      actionText: instructions,
      contactText,
      contactEmail: CONTACT_EMAIL,
      footerTitle: FOOTER_TITLE,
      footerText: FOOTER_TEXT,
      gradientFrom: stage.gradientFrom,
      gradientTo: stage.gradientTo,
      titleSize: stage.titleSize,
      headerPadding: stage.headerPadding,
    });

    // La previsualizacion corta aqui: el correo ya esta armado con los mismos
    // datos del envio real, pero no sale nada ni queda registrado en el
    // historial. Asi lo que se revisa es exactamente lo que se enviaria.
    if (payload.preview) {
      return NextResponse.json({
        data: {
          subject,
          to: recipients,
          cc: ccRecipients,
          html,
          text: plainText,
        },
      });
    }

    if (!payload.manualOnly) {
      await sendEmail({
        to: recipients,
        cc: ccRecipients.length > 0 ? ccRecipients : undefined,
        subject,
        text: plainText,
        html,
        audit: {
          source: `alerta-${payload.alertType}-${payload.alertKind}`,
          actorUsername: session.username,
        },
      });
    }

    const { error: insertError, data: insertData } = await client
      .from("notifications_alertas_envios")
      .insert({
        program_id: payload.programId,
        alert_type: payload.alertType,
        alert_kind: payload.alertKind,
        // Ciclo al que pertenece el envio: si el programa renueva y cambia su
        // fecha de vencimiento, las alertas del ciclo siguiente se rehabilitan.
        cycle_date: expirationDate ? expirationDate.slice(0, 10) : null,
        sent_at: new Date().toISOString(),
        actor_username: session.username,
        recipients,
      })
      .select("id, program_id, alert_type, alert_kind, cycle_date, sent_at, actor_username, recipients")
      .single();

    if (insertError) {
      return NextResponse.json({ error: insertError.message }, { status: 500 });
    }

    // Mismo campo deducido que devuelve el GET; aqui se sabe de primera mano si
    // salio el correo, sin necesidad de consultar la auditoria.
    return NextResponse.json({ ok: true, data: { ...insertData, email_sent: !payload.manualOnly } });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown send alert error";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
