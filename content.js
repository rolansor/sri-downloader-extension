/**
 * Descargador de Comprobantes SRI - Content Script
 * Extractor de datos del DOM del SRI. Solo lectura, no ejecuta descargas.
 * Se inyecta en paginas de srienlinea.sri.gob.ec via manifest content_scripts.
 */

// Evitar reinyeccion del script (puede ocurrir al recargar o navegar)
if (window.SRI_DOWNLOADER_LOADED) {
  // Ya cargado, ignorar reinyeccion
} else {
  window.SRI_DOWNLOADER_LOADED = true;

/**
 * Obtiene las filas de la tabla de comprobantes (recibidos o emitidos, segun
 * cual exista en la pagina) y extrae los datos relevantes de cada documento.
 * Estos datos solo alimentan la lista y el estimado del popup; el background
 * tiene su propio extractor (obtenerDatosPagina) con mas campos para la
 * descarga. Si cambia el DOM del SRI hay que actualizar ambos.
 * @returns {{documentos: Array<Object>, total: number, origen: 'recibidos'|'emitidos', sinConsulta?: boolean}|{error: string}}
 *   sinConsulta=true indica pantalla de emitidos con formulario pero sin tabla
 */
function obtenerFilasTabla() {
  // Detectar en que pantalla estamos: recibidos o emitidos
  let tabla = document.querySelector(SRI_CONFIG.SELECTORES.TABLA_RECIBIDOS);
  let origen = 'recibidos';
  if (!tabla) {
    tabla = document.querySelector(SRI_CONFIG.SELECTORES.TABLA_EMITIDOS);
    origen = 'emitidos';
  }
  if (!tabla) {
    // Pantalla de emitidos sin consulta ejecutada (o dia sin datos): no hay
    // tabla pero si el formulario de consulta. El popup permite igual el
    // modo mes, que consulta dia por dia automaticamente.
    if (document.querySelector(SRI_CONFIG.SELECTORES.EMITIDOS_FECHA_INPUT)) {
      return { documentos: [], total: 0, origen: 'emitidos', sinConsulta: true };
    }
    return { error: 'No se encontro la tabla de comprobantes. Asegurate de estar en la pagina correcta.' };
  }

  const filas = tabla.querySelectorAll('tr');
  const documentos = [];

  filas.forEach((fila, index) => {
    const celdas = fila.querySelectorAll('td');
    const linkXml = fila.querySelector(SRI_CONFIG.SELECTORES.LINK_XML);
    const linkPdf = fila.querySelector(SRI_CONFIG.SELECTORES.LINK_PDF);

    if (origen === 'recibidos' && celdas.length >= 6) {
      documentos.push({
        index: index,            // Indice de la fila en la tabla
        nro: celdas[0]?.textContent?.trim() || '',        // Numero de fila
        ruc: celdas[1]?.textContent?.trim().split('\n')[0] || '',  // RUC del emisor
        tipoYSerie: celdas[2]?.textContent?.trim() || '', // Tipo + serie (ej: "Factura 001-001-000123")
        claveAcceso: celdas[3]?.textContent?.trim() || '', // Clave de acceso (identificador unico)
        fecha: celdas[5]?.textContent?.trim() || '',       // Fecha de emision
        tieneXml: !!linkXml,     // Si tiene link de descarga XML
        tienePdf: !!linkPdf,     // Si tiene link de descarga PDF
        linkXmlId: linkXml?.id,  // ID del elemento HTML del link XML
        linkPdfId: linkPdf?.id,  // ID del elemento HTML del link PDF
      });
    } else if (origen === 'emitidos' && celdas.length >= 9) {
      // Emitidos: Nro | Tipo y serie | Clave acceso | Fecha/hora aut | Fecha emision |
      // Valor | IVA | Total | RIDE(pdf) | Docs relacionados. No hay link XML:
      // el XML se obtiene del web service de autorizacion con la clave de acceso.
      const claveAcceso = celdas[2]?.textContent?.trim() || '';
      documentos.push({
        index: index,
        nro: celdas[0]?.textContent?.trim() || '',
        ruc: '',                 // El emisor es el propio usuario (se completa en background)
        tipoYSerie: celdas[1]?.textContent?.trim() || '',
        claveAcceso: claveAcceso,
        fecha: celdas[4]?.textContent?.trim() || '',       // Fecha de emision
        tieneXml: !!claveAcceso, // XML disponible via web service
        tienePdf: !!linkPdf,     // RIDE
        linkXmlId: null,
        linkPdfId: linkPdf?.id,
      });
    }
  });

  return { documentos, total: documentos.length, origen };
}

/**
 * Obtiene la informacion de paginacion del componente PrimeFaces.
 * Busca el texto "(X of Y)" en el paginador para extraer pagina actual y total.
 * @returns {Object} Objeto con pagina actual y total de paginas
 * @returns {number} [].actual - Numero de pagina actual
 * @returns {number} [].total - Total de paginas
 */
function obtenerPaginacion() {
  const paginador = document.querySelector(SRI_CONFIG.SELECTORES.PAGINADOR);
  if (!paginador) {
    return { actual: 1, total: 1 };
  }

  const match = paginador.textContent.match(/\((\d+) of (\d+)\)/);
  if (match) {
    return {
      actual: parseInt(match[1]),
      total: parseInt(match[2])
    };
  }

  return { actual: 1, total: 1 };
}

/**
 * Listener de mensajes del popup.
 * Responde a la accion 'obtenerDocumentos' extrayendo datos de la tabla y paginacion.
 */
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === 'obtenerDocumentos') {
    const datos = obtenerFilasTabla();
    const paginacion = obtenerPaginacion();
    sendResponse({ ...datos, paginacion });
  }
  // Otras acciones (las iva* de iva.js: ivaEstado, ivaAuto...) no se responden
  // aqui: responder con error pisaria la respuesta del otro listener
  return false;
});

// =====================================================
// Descarga automatica al consultar (recibidos)
// =====================================================
// Con la casilla "Descargar automaticamente al consultar" (popup, clave
// autoDescargaRecibidos), cuando el usuario resuelve el captcha y aparece
// una consulta NUEVA en la tabla de recibidos, se pide al background que
// descargue todo con el ultimo tipo elegido (XML/PDF/Ambos).
// Una consulta nueva se reconoce por su "firma": claves de la pagina 1 +
// total de paginas. Asi no se dispara al paginar (a mano o durante la propia
// descarga) ni al volver a la pagina 1 de la misma consulta. La firma vive en
// sessionStorage por si la consulta recarga la pagina.

let autoDescargaActiva = false;
let ultimaFirmaTabla = sessionStorage.getItem('sriAutoDescargaFirma') || null;
let temporizadorAutoDescarga = null;

/**
 * Firma de la consulta de recibidos en pantalla, o null si no hay tabla con
 * comprobantes o el paginador no esta en la pagina 1
 * @returns {string|null}
 */
function firmaConsultaRecibidos() {
  if (!document.querySelector(SRI_CONFIG.SELECTORES.TABLA_RECIBIDOS)) return null;
  const datos = obtenerFilasTabla();
  if (datos.error || datos.origen !== 'recibidos' || datos.documentos.length === 0) return null;
  const pag = obtenerPaginacion();
  if (pag.actual !== 1) return null;
  return `${datos.documentos.map(d => d.claveAcceso).join(',')}|${pag.total}`;
}

/** Guarda la firma actual como "ya vista" (sin disparar la descarga) */
function marcarConsultaVista() {
  const firma = firmaConsultaRecibidos();
  if (!firma) return;
  ultimaFirmaTabla = firma;
  sessionStorage.setItem('sriAutoDescargaFirma', firma);
}

/**
 * Aviso flotante breve en la pagina del SRI
 * @param {string} texto
 */
function avisoAutoDescarga(texto) {
  const previo = document.getElementById('sri-auto-descarga-aviso');
  if (previo) previo.remove();
  const div = document.createElement('div');
  div.id = 'sri-auto-descarga-aviso';
  div.textContent = texto;
  div.style.cssText = 'position:fixed;bottom:20px;right:20px;z-index:2147483647;background:#1565c0;color:#fff;' +
    'padding:10px 14px;border-radius:6px;font:13px "Segoe UI",sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.3);max-width:320px;';
  document.body.appendChild(div);
  setTimeout(() => div.remove(), 6000);
}

/** Si hay una consulta nueva en pantalla, pide al background que la descargue */
function revisarConsultaNueva() {
  if (!autoDescargaActiva) return;
  const firma = firmaConsultaRecibidos();
  if (!firma || firma === ultimaFirmaTabla) return;
  ultimaFirmaTabla = firma;
  sessionStorage.setItem('sriAutoDescargaFirma', firma);

  chrome.runtime.sendMessage({ action: 'autoDescargaRecibidos' }, (response) => {
    if (chrome.runtime.lastError) return;
    if (response?.status === 'iniciado') {
      avisoAutoDescarga(`Descarga automatica iniciada (${response.tipoDescarga.toUpperCase()}). Puedes seguir el progreso en el icono de la extension.`);
    } else if (response?.status === 'ocupado') {
      avisoAutoDescarga('Ya hay una descarga en curso: esta consulta no se descargo automaticamente.');
    }
  });
}

// Las respuestas del SRI re-renderizan la tabla por AJAX: esperar a que el
// DOM se asiente antes de mirar (debounce)
new MutationObserver(() => {
  if (!autoDescargaActiva) return;
  clearTimeout(temporizadorAutoDescarga);
  temporizadorAutoDescarga = setTimeout(revisarConsultaNueva, 800);
}).observe(document.body, { childList: true, subtree: true });

chrome.storage.local.get('autoDescargaRecibidos').then(({ autoDescargaRecibidos }) => {
  autoDescargaActiva = autoDescargaRecibidos === true;
  // Al cargar la pagina: si la consulta recargo la pagina, la tabla ya esta aqui
  if (autoDescargaActiva) revisarConsultaNueva();
}).catch(() => {});

chrome.storage.onChanged.addListener((cambios, area) => {
  if (area !== 'local' || !cambios.autoDescargaRecibidos) return;
  autoDescargaActiva = cambios.autoDescargaRecibidos.newValue === true;
  // Al activarla, lo que ya esta en pantalla NO se descarga: solo las
  // consultas siguientes
  if (autoDescargaActiva) marcarConsultaVista();
});

} // Fin del bloque if (!window.SRI_DOWNLOADER_LOADED)
