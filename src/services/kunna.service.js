// Tiempo máximo de espera a KUNNA (menor que el del orquestador, que es 10 s)
const TIMEOUT_MS = 8000;

// Crear un error con el código HTTP que debe devolver el controlador
function crearError(mensaje, status) {
    const error = new Error(mensaje);
    error.status = status;
    return error;
}

// Calcular el rango de fechas que pedimos a KUNNA
// Antes de las 23:00 se predice hoy; a partir de las 23:00, mañana
function getTimeRange() {
    const ahora = new Date();
    const predictionDate = new Date(Date.UTC(
        ahora.getFullYear(),
        ahora.getMonth(),
        ahora.getDate()
    ));
    if (ahora.getHours() >= 23) {
        predictionDate.setUTCDate(predictionDate.getUTCDate() + 1);
    }
    // Final (exclusivo): el día que queremos predecir
    const end = new Date(predictionDate);
    // Inicio: tres días antes
    const start = new Date(predictionDate);
    start.setUTCDate(start.getUTCDate() - 3);
    return { start, end, predictionDate };
}

// TODO 1: llamar a KUNNA y obtener el consumo agregado por día
async function fetchKunna(timeStart, timeEnd) {
    const headers = {
        "Content-Type": "application/json",
        "x-token-open-api": process.env.TOKEN
    };
    const body = {
        time_range: {
            start: timeStart.toISOString(),
            end: timeEnd.toISOString()
        },
        aggregation: {
            operations: "sum",
            interval_minutes: 1440,
            group_by: "device_id"
        },
        filters: [
            { field: "magnitude", values: ["electricityfacility"] },
            { field: "device_id", values: [process.env.KUNNA_ALIAS] }
        ],
        export_format: "json"
    };
    let response;
    let data;
    try {
        response = await fetch(process.env.KUNNA_URL, {
            method: "POST",
            headers: headers,
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(TIMEOUT_MS)
        });
        if (response.ok) {
            data = await response.json();
        }
    } catch (err) {
        console.error(err);
        // KUNNA ha tardado demasiado en responder
        if (err.name === "TimeoutError") {
            throw crearError("KUNNA_TIMEOUT", 504);
        }
        // KUNNA no responde o su respuesta no es un JSON válido
        throw crearError("KUNNA_CONNECTION_ERROR", 502);
    }
    // KUNNA ha respondido con un error
    if (!response.ok) {
        throw crearError(`KUNNA_BAD_STATUS:${response.status}`, 502);
    }
    return data;
}

// TODO 2: quedarnos con la fecha y el consumo de cada día
function processMeasurements(data) {
    // Extraer los registros de la respuesta
    const records = data?.data?.records;
    if (!Array.isArray(records)) {
        throw crearError("KUNNA_INVALID_RESULT", 502);
    }
    // Transformar los registros
    const measurements = records.map(r => ({
        timestamp: r.timestamp,
        consumption: Number(r.value)
    }));
    // Ordenar cronológicamente, del más reciente al más antiguo
    measurements.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    // Validar que tenemos los tres días necesarios
    if (measurements.length < 3) {
        throw crearError("KUNNA_NOT_ENOUGH_DATA", 502);
    }
    // Devolver las medidas procesadas
    return measurements.slice(0, 3);
}

// TODO 3: construir el vector de siete features en el orden del contrato
function buildFeatures(measurements, predictionDate) {
    const consumo_t = measurements[0].consumption;
    const consumo_t_1 = measurements[1].consumption;
    const consumo_t_2 = measurements[2].consumption;
    // Adaptar las fechas de JavaScript a la numeración de Python/Pandas
    const hora = predictionDate.getUTCHours();
    const dia_semana = (predictionDate.getUTCDay() + 6) % 7; // lunes = 0
    const mes = predictionDate.getUTCMonth() + 1;            // 1-12
    const dia_mes = predictionDate.getUTCDate();
    return [
        consumo_t,
        consumo_t_1,
        consumo_t_2,
        hora,
        dia_semana,
        mes,
        dia_mes
    ];
}

// Adquirir y preparar una muestra completa para guardarla en MongoDB
async function acquireSample() {
    const timeRange = getTimeRange();
    console.log("Rango temporal:", timeRange);

    // TODO 1: Obtener los datos desde KUNNA.
    const data = await fetchKunna(timeRange.start, timeRange.end);

    // TODO 2: Procesar los datos recibidos.
    const measurements = processMeasurements(data);
    console.log("Medidas procesadas:", measurements);

    // TODO 3: Construir el vector de siete features.
    const features = buildFeatures(
        measurements,
        timeRange.predictionDate
    );
    console.log("Features:", features);

    // TODO 4: Devolver la muestra con toda la información para la persistencia
    return {
        source: "KUNNA",
        deviceId: process.env.KUNNA_ALIAS,
        magnitude: "electricityfacility",
        metric: "kWh",
        timeStart: timeRange.start,
        timeEnd: timeRange.end,
        predictionDate: timeRange.predictionDate,
        measurements: measurements,
        features: features,
        featureCount: features.length
    };
}

module.exports = {
    acquireSample
};
