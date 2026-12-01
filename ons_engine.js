
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.FIBRX_ON_ENGINE = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const FLOW_BASE_VN = 100;
  const MAX_MARKET_AGE_HOURS = 72;

  function numeroValido(v) {
    return v !== null && v !== undefined && v !== "" &&
      typeof v !== "boolean" && Number.isFinite(Number(v));
  }

  function precioPorVN(precioBase100) {
    return numeroValido(precioBase100) && Number(precioBase100) > 0
      ? Number(precioBase100) / FLOW_BASE_VN : null;
  }

  function monedaPrecio(m) {
    const raw = String(m?.moneda_precio_especie || m?.precio_especie_moneda || "").trim();
    if (/^ARS$/i.test(raw) || /PESOS?/i.test(raw)) return "ARS";
    if (/USD/i.test(raw) && /MEP/i.test(raw)) return "USD MEP";
    if (/USD/i.test(raw) && /CCL/i.test(raw)) return "USD CCL";
    return raw || null;
  }

  function estadoContractual(item, m) {
    return m?.validacion_contractual?.estado ||
      item?.controles_publicacion_individuales?.validacion_contractual?.estado ||
      "PENDIENTE_VERIFICACION";
  }

  function antiguedadHoras(fechaConsulta, ahora) {
    const ts = Date.parse(fechaConsulta || "");
    if (!Number.isFinite(ts)) return null;
    return (ahora.getTime() - ts) / 3600000;
  }

  function calcular(item, data, capital, monedaCapital, horizonteMeses, ahora = new Date()) {
    const m = item?.mercado || {};
    const controles = item?.controles_publicacion_individuales || {};
    const ticker = item?.ticker || m?.ticker || "ON";
    const precio = Number(m?.precio_especie);
    const precioUnitario = precioPorVN(m?.precio_especie);
    const monedaCotizacion = monedaPrecio(m);
    const errores = [];

    if (controles?.precio?.publicable !== true || m?.precio_utilizable === false)
      errores.push("El motor de ingesta no habilita este precio para publicación/cálculo.");
    if (m?.precioStale === true)
      errores.push("La API marca la cotización como desactualizada.");
    if (precioUnitario === null)
      errores.push("No existe un precio positivo y numérico por cada 100 VN.");
    const edad = antiguedadHoras(data?.fecha_consulta_utc, ahora);
    if (edad === null)
      errores.push("El JSON no informa una fecha de consulta válida.");
    else if (edad < -1 || edad > MAX_MARKET_AGE_HOURS)
      errores.push(`La consulta tiene ${Math.max(0, edad).toFixed(1)} horas; se exige una antigüedad máxima de ${MAX_MARKET_AGE_HOURS} horas.`);

    if (!numeroValido(capital) || Number(capital) <= 0)
      errores.push("Ingresá un capital positivo.");
    if (!Number.isInteger(horizonteMeses) || horizonteMeses < 1 || horizonteMeses > 360)
      errores.push("El horizonte debe ser un número entero entre 1 y 360 meses.");
    if (!monedaCotizacion)
      errores.push("La moneda de cotización no está identificada.");
    if (monedaCapital !== monedaCotizacion)
      errores.push(`El capital está expresado en ${monedaCapital}; la especie cotiza en ${monedaCotizacion}. No se realiza conversión automática.`);

    if (errores.length) return { ok: false, ticker, errores };

    const nominal = Math.floor(Number(capital) / precioUnitario);
    if (nominal < 1) {
      return { ok: false, ticker, errores: ["El capital no alcanza para comprar 1 VN al precio observado, sin considerar comisiones ni lote mínimo."] };
    }
    const importe = nominal * precioUnitario;
    const saldo = Number(capital) - importe;

    const estado = estadoContractual(item, m);
    const conflicto = estado === "CONFLICTO_CONFIRMADO";
    const flujos = Array.isArray(m?.flujos) ? m.flujos : [];
    const validacionFlujos = m?.validacion_contractual?.flujos_api;
    const flujosEstructuralmenteValidos =
      validacionFlujos?.valido === true &&
      flujos.length > 0 &&
      flujos.every(f => /^\d{4}-\d{2}-\d{2}$/.test(String(f?.fecha || "")) &&
        numeroValido(f?.monto) && Number(f.monto) >= 0);

    const monedaFlujos = String(m?.moneda_denominacion_api || "").trim() || "No informada";
    const tc = String(m?.tcType || "").toUpperCase();
    const monedasCompatibles =
      (monedaCotizacion === "ARS" && monedaFlujos.toUpperCase() === "ARS") ||
      (monedaCotizacion === "USD MEP" && monedaFlujos.toUpperCase() === "USD" && tc === "MEP") ||
      (monedaCotizacion === "USD CCL" && monedaFlujos.toUpperCase() === "USD" && tc === "CCL");

    const fechaInicio = new Date(ahora.getFullYear(), ahora.getMonth(), ahora.getDate());
    const fechaFin = new Date(fechaInicio.getFullYear(), fechaInicio.getMonth() + horizonteMeses, fechaInicio.getDate());
    const fechaFinISO = `${fechaFin.getFullYear()}-${String(fechaFin.getMonth()+1).padStart(2,"0")}-${String(fechaFin.getDate()).padStart(2,"0")}`;

    const cronograma = item?.maestro_contractual?.cronograma_amortizacion;
    const amortizacionesValidas = Array.isArray(cronograma) && cronograma.every(a =>
      Array.isArray(a) && /^\d{4}-\d{2}-\d{2}$/.test(String(a[0] || "")) &&
      numeroValido(a[1]) && Number(a[1]) >= 0 && Number(a[1]) <= 1);
    const sumaAmortizacion = amortizacionesValidas
      ? cronograma.reduce((s, a) => s + Number(a[1]), 0) : NaN;
    const cronogramaUtilizable = amortizacionesValidas && sumaAmortizacion <= 1.000001;

    let escenarioFlujos = [];
    let bloqueosFlujos = [];
    let totalCuponesHorizonte = null;
    let totalAmortizacionHorizonte = null;
    let totalCobrosHorizonte = null;
    let nominalRestante = null;
    let totalCobrosHastaVencimiento = null;
    let diferenciaNominalBruta = null;

    if (conflicto) {
      bloqueosFlujos.push("Conflicto contractual confirmado: se bloquean cupones, amortizaciones y saldo de capital.");
    } else if (!flujosEstructuralmenteValidos) {
      bloqueosFlujos.push("Los flujos de API no superaron la validación estructural o están incompletos.");
    } else if (!cronogramaUtilizable) {
      bloqueosFlujos.push("No hay un cronograma de amortización utilizable para separar devolución de capital y cupones.");
    } else {
      const amortPorFecha = new Map(cronograma.map(a => [String(a[0]), Number(a[1]) * FLOW_BASE_VN]));
      escenarioFlujos = flujos
        .filter(f => f.fecha > `${fechaInicio.getFullYear()}-${String(fechaInicio.getMonth()+1).padStart(2,"0")}-${String(fechaInicio.getDate()).padStart(2,"0")}`)
        .sort((a,b) => a.fecha.localeCompare(b.fecha))
        .map(f => {
          const amortVN100 = amortPorFecha.get(f.fecha) || 0;
          const totalVN100 = Number(f.monto);
          const cuponVN100 = totalVN100 - amortVN100;
          return {
            fecha: f.fecha,
            cupon: cuponVN100 * nominal / FLOW_BASE_VN,
            amortizacion: amortVN100 * nominal / FLOW_BASE_VN,
            total: totalVN100 * nominal / FLOW_BASE_VN
          };
        });

      if (escenarioFlujos.some(f => f.cupon < -0.000001))
        bloqueosFlujos.push("Algún flujo total es menor que la amortización estimada; no se puede separar cupón y capital.");
      else {
        const hastaHorizonte = escenarioFlujos.filter(f => f.fecha <= fechaFinISO);
        totalCuponesHorizonte = hastaHorizonte.reduce((s,f)=>s+Math.max(0,f.cupon),0);
        totalAmortizacionHorizonte = hastaHorizonte.reduce((s,f)=>s+f.amortizacion,0);
        totalCobrosHorizonte = hastaHorizonte.reduce((s,f)=>s+f.total,0);
        const amortPagadaVN100 = cronograma
          .filter(a => a[0] <= fechaFinISO)
          .reduce((s,a)=>s+Number(a[1])*FLOW_BASE_VN,0);
        nominalRestante = Math.max(0, nominal * (1 - amortPagadaVN100/FLOW_BASE_VN));

        const ultimoFlujo = flujos.reduce((max,f)=>String(f.fecha)>max?String(f.fecha):max,"");
        const vencimiento = String(m?.vencimiento_api || "");
        const flujoCompleto = ultimoFlujo && vencimiento && ultimoFlujo === vencimiento;
        if (flujoCompleto && fechaFinISO >= ultimoFlujo && monedasCompatibles) {
          totalCobrosHastaVencimiento = escenarioFlujos.reduce((s,f)=>s+f.total,0);
          diferenciaNominalBruta = totalCobrosHastaVencimiento - importe;
        }
      }
    }

    const estadoDocumental = item?.maestro_contractual?.estado_documental || "PENDIENTE_VERIFICACION_OFICIAL";
    return {
      ok: true, ticker, capital: Number(capital), monedaCapital, monedaCotizacion,
      precioBase100: precio, precioPorVN: precioUnitario, nominal,
      importeInvertido: importe, saldoNoInvertido: saldo,
      horizonteMeses, fechaFinISO, edadHoras: edad,
      estadoContractual: estado, estadoDocumental,
      monedaFlujos, monedasCompatibles,
      flujosBloqueados: bloqueosFlujos.length > 0,
      bloqueosFlujos, flujos: escenarioFlujos.filter(f => f.fecha <= fechaFinISO),
      totalCuponesHorizonte, totalAmortizacionHorizonte, totalCobrosHorizonte,
      nominalRestante, totalCobrosHastaVencimiento, diferenciaNominalBruta,
      supuestoBaseFlujos: FLOW_BASE_VN
    };
  }

  return {
    precioPorVN, monedaPrecio, calcular,
    calcularEdadHoras: (fecha, ahora = new Date()) => antiguedadHoras(fecha, ahora),
    FLOW_BASE_VN, MAX_MARKET_AGE_HOURS
  };
});
