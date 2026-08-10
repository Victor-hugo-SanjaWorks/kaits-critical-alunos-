const cron = require('node-cron');
const fs = require('fs');
const path = require('path');
const { runFullSync } = require('./sync');
const { getCriticalStudents } = require('./analyzer');
const whatsappService = require('./whatsappService');

const DATA_DIR = process.env.DATA_DIR || './data';
let currentTask = null;

// Helper para data (ontem ou hoje) -> retorna YYYY-MM-DD
function getDateString(offsetDays = 0) {
    const d = new Date();
    d.setDate(d.getDate() + offsetDays);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
}

// Helper para descobrir turno a partir do nome da turma
function getTurnoFromTurma(turmaNome) {
    if (!turmaNome) return 'desconhecido';
    const match = turmaNome.match(/(\d{1,2})h(\d{2})/);
    if (match) {
        const hour = parseInt(match[1], 10);
        if (hour < 12) return 'manha';
        if (hour < 18) return 'tarde';
        return 'noite';
    }
    return 'desconhecido';
}

const AUTOMATIONS_FILE = path.join(DATA_DIR, 'automations.json');
let activeCronJobs = {};

function loadAutomations() {
    if (fs.existsSync(AUTOMATIONS_FILE)) {
        try {
            return JSON.parse(fs.readFileSync(AUTOMATIONS_FILE, 'utf8'));
        } catch (e) {
            console.error("Erro ao ler automations.json", e);
        }
    } else {
        // Tentar fallback se ainda tiver config velha e não foi migrada pelo index.js
        const oldFile = path.join(DATA_DIR, 'config_wa.json');
        if (fs.existsSync(oldFile)) {
            try {
                return [{
                    id: 'legacy',
                    name: 'Automação Padrão',
                    active: true,
                    ...JSON.parse(fs.readFileSync(oldFile, 'utf8'))
                }];
            } catch(e){}
        }
    }
    return [];
}

async function executeSyncRoutine(automationConfig) {
    console.log(`[CRON] Iniciando pré-sincronização para: "${automationConfig.name}"...`);
    
    const token = process.env.KAITS_TOKEN;
    if (!token) {
        console.error(`[CRON - ${automationConfig.name}] Abortado: Token KAITS_TOKEN não configurado no .env`);
        return;
    }

    console.log(`[CRON - ${automationConfig.name}] Sincronizando dados mais recentes da Kaits...`);
    try {
        await runFullSync(token, DATA_DIR);
        console.log(`[CRON - ${automationConfig.name}] Sincronização prévia concluída com sucesso.`);
    } catch (e) {
        console.error(`[CRON - ${automationConfig.name}] Erro na sincronização prévia...`, e);
    }
}

async function executeDispatchRoutine(automationConfig) {
    console.log(`[CRON] Iniciando rotina de disparos: "${automationConfig.name}"...`);
    
    const token = process.env.KAITS_TOKEN;
    if (!token) {
        console.error(`[CRON - ${automationConfig.name}] Abortado: Token KAITS_TOKEN não configurado no .env`);
        return;
    }

    if (!automationConfig.template) {
        console.error(`[CRON - ${automationConfig.name}] Abortado: Template de mensagem ausente.`);
        return;
    }

    // 2. Obter alunos
    console.log(`[CRON - ${automationConfig.name}] Analisando alunos críticos...`);
    const { criticos: criticalStudents } = getCriticalStudents(DATA_DIR);

    if (!criticalStudents || criticalStudents.length === 0) {
        console.log(`[CRON - ${automationConfig.name}] Nenhum aluno crítico encontrado no momento.`);
        return;
    }

    // 3. Aplicar Filtros (Turma, Turno, Faltas e Data)
    const minAbs = automationConfig.minAbsences || 2;
    const maxAbs = automationConfig.maxAbsences || 99;
    const targetTurma = automationConfig.turma || "";
    const targetTurno = automationConfig.turno || "";
    const targetDateSelection = automationConfig.targetDate || "hoje"; // "hoje", "ontem", "ambas"

    const dateHoje = getDateString(0);
    const dateOntem = getDateString(-1);

    const coordReportStudents = [];

    const filteredStudents = criticalStudents.filter(s => {
        // Filtro de turma
        if (targetTurma !== "" && s.ultimaTurma !== targetTurma) return false;

        // Filtro de turno
        if (targetTurno !== "") {
            if (getTurnoFromTurma(s.ultimaTurma) !== targetTurno) return false;
        }

        // Filtro de DATA DA FALTA
        const cleanDate = s.ultimaDataFalta ? s.ultimaDataFalta.replace(/'/g, '') : ""; 
        if (targetDateSelection === 'hoje' && cleanDate !== dateHoje) return false;
        if (targetDateSelection === 'ontem' && cleanDate !== dateOntem) return false;
        if (targetDateSelection === 'ambas' && cleanDate !== dateHoje && cleanDate !== dateOntem) return false;

        // Verifica teto de faltas (Coordenação)
        if (s.faltasConsecutivas > maxAbs) {
            coordReportStudents.push(s);
            return false;
        }

        // Filtro mínimo de faltas para fluxo normal
        if (s.faltasConsecutivas < minAbs) return false;

        // Filtro de telefone (obrigatório para fluxo normal)
        if (!s.telefone) return false;

        return true;
    });

    console.log(`[CRON - ${automationConfig.name}] ${filteredStudents.length} alunos aprovaram na regra. Adicionando à fila...`);

    if (filteredStudents.length > 0) {
        const added = whatsappService.addBulkToQueue(filteredStudents, automationConfig);
        console.log(`[CRON - ${automationConfig.name}] ${added} disparos novos enfileirados.`);
    }

    // Relatório da Coordenação
    if (coordReportStudents.length > 0 && automationConfig.coordPhone) {
        let reportText = `*🚨 Relatório de Alunos Críticos (Acima de ${maxAbs} faltas) - ${automationConfig.name} 🚨*\n\n`;
        coordReportStudents.forEach(s => {
            reportText += `- *${s.nomeCompleto || s.nome}*\n  ID: ${s.idMatric} | Turma: ${s.ultimaTurma}\n  Faltas: ${s.faltasConsecutivas}\n\n`;
        });
        
        whatsappService.addCoordinationReport(automationConfig.coordPhone, reportText.trim());
        console.log(`[CRON - ${automationConfig.name}] Relatório gerado para ${coordReportStudents.length} alunos excedentes.`);
    }
}

function startCron() {
    // Para todos os jobs atuais
    Object.values(activeCronJobs).forEach(task => task.stop());
    activeCronJobs = {};

    const automations = loadAutomations();
    
    if (automations.length === 0) {
        console.log("[CRON] Nenhuma automação configurada no momento.");
        return;
    }

    automations.forEach(config => {
        if (!config.active) {
            console.log(`[CRON] Automação "${config.name}" está inativa.`);
            return;
        }

        let timeString = config.cronTime || "19:00";
        let [hour, minute] = timeString.split(':');
        if (!hour || !minute) {
            hour = "19";
            minute = "00";
        }

        const cronExpressionDispatch = `${parseInt(minute, 10)} ${parseInt(hour, 10)} * * *`;
        
        let d = new Date();
        d.setHours(parseInt(hour, 10), parseInt(minute, 10), 0, 0);
        d.setMinutes(d.getMinutes() - 30);
        const syncHour = d.getHours();
        const syncMinute = d.getMinutes();
        const cronExpressionSync = `${syncMinute} ${syncHour} * * *`;
        
        console.log(`[CRON] Automação "${config.name}" configurada para sincronizar às ${String(syncHour).padStart(2,'0')}:${String(syncMinute).padStart(2,'0')} e disparar às ${hour}:${minute}`);

        const taskSync = cron.schedule(cronExpressionSync, () => {
            executeSyncRoutine(config);
        });

        const taskDispatch = cron.schedule(cronExpressionDispatch, () => {
            executeDispatchRoutine(config);
        });
        
        activeCronJobs[`${config.id}_sync`] = taskSync;
        activeCronJobs[`${config.id}_dispatch`] = taskDispatch;
    });
}

function reloadConfig() {
    console.log("[CRON] Recarregando configurações de múltiplas automações...");
    startCron();
}

module.exports = {
    startCron,
    reloadConfig
};
