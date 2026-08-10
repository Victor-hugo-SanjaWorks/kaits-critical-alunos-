const fs = require('fs');
const path = require('path');

// Helper to handle problematic responses from Kaits (SQL errors/warnings mixed with JSON)
async function parseKaitsResponse(response, context = '') {
    const text = await response.text();
    try {
        return JSON.parse(text);
    } catch (e) {
        const match = text.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
        if (match) {
            try { return JSON.parse(match[0]); } catch (err) { }
        }
        throw new Error(`${context}: Resposta inválida da API (não JSON). Trecho: ${text.substring(0, 150).replace(/\n/g, ' ')}`);
    }
}

// Queue to serialize API calls nicely and avoid hitting rate limits
class AsyncQueue {
    constructor(delayMs = 50) {
        this.promise = Promise.resolve();
        this.delayMs = delayMs;
    }
    async enqueue(fn) {
        return new Promise((resolve, reject) => {
            this.promise = this.promise.then(async () => {
                try {
                    const res = await fn();
                    resolve(res);
                } catch (e) {
                    reject(e);
                }
                if (this.delayMs) {
                    await new Promise(r => setTimeout(r, this.delayMs));
                }
            });
        });
    }
}

const kaitsQueue = new AsyncQueue(30);

async function fetchKaits(url, options) {
    return kaitsQueue.enqueue(() => fetch(url, options));
}

// Global state for sync progress
const syncStatus = {
    isSyncing: false,
    progress: 0,
    total: 0,
    currentTask: 'Pronto para sincronizar',
    lastSyncTime: null
};

// Local cache functions
function getCachePath(cacheDir, key) {
    return path.join(cacheDir, `${key}.json`);
}

function getCache(cacheDir, key) {
    const p = getCachePath(cacheDir, key);
    if (fs.existsSync(p)) {
        try {
            return JSON.parse(fs.readFileSync(p, 'utf8'));
        } catch (e) {
            return null;
        }
    }
    return null;
}

function setCache(cacheDir, key, data) {
    const p = getCachePath(cacheDir, key);
    fs.writeFileSync(p, JSON.stringify(data, null, 2));
}

async function syncTelefones(cacheDir, token, matriculasArray) {
    const telefonesCachePath = path.join(cacheDir, 'telefones.json');
    let telefones = {};
    if (fs.existsSync(telefonesCachePath)) {
        try { telefones = JSON.parse(fs.readFileSync(telefonesCachePath, 'utf8')); } catch(e){}
    }

    // Obter idAlun únicos de todos os alunos ativos (tipo === '')
    const activeAlunos = [...new Set(matriculasArray.filter(m => !m.tipo || m.tipo.trim() === '').map(m => m.idAlun))].filter(Boolean);
    
    let updated = false;
    let checked = 0;
    console.log(`[Sync] Verificando telefones para ${activeAlunos.length} alunos ativos...`);
    
    for (const idAlun of activeAlunos) {
        // Entradas de deploys anteriores ficaram salvas em formato mais antigo
        // (string pura, ou objeto sem telefoneAluno/nascimentoAluno). Tratamos
        // isso como "não migrado" e forçamos o refetch.
        const entry = telefones[idAlun];
        const needsMigration = !entry || typeof entry === 'string' || entry.telefoneAluno === undefined;
        if (needsMigration) {
            try {
                const res = await fetchKaits('https://api.kaits.com.br/alunos/', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
                    body: `token=${encodeURIComponent(token)}&acao=umAluno&idAluno=${idAlun}`
                });

                if (res.ok) {
                    const json = await parseKaitsResponse(res, `Telefone Aluno ${idAlun}`);
                    if (json.sucesso === '1' && json.aluno) {
                        const fones = json.aluno.fones || [];
                        const responsaveis = json.aluno.responsaveis || [];

                        // Prioriza o responsável pedagógico (motivo do contato é falta em aula,
                        // não cobrança), depois o financeiro como melhor sinal disponível na ausência
                        // de flag pedagógica, e por último o primeiro responsável cadastrado.
                        const responsavel = responsaveis.find(r => r.ehPedagogico === 1)
                            || responsaveis.find(r => r.ehFinanceiro === 1)
                            || responsaveis[0];

                        const respTelefoneRaw = responsavel ? (responsavel.cel || responsavel.fone || '') : '';
                        const respTelefoneLimpo = respTelefoneRaw.replace(/\D/g, '');

                        const cel = fones.find(f => f.tipo && (f.tipo.toLowerCase().includes('celular') || f.tipo.toLowerCase().includes('whats'))) || fones[0];
                        const telefoneAlunoLimpo = cel ? `${cel.ddi || '55'}${cel.ddd || ''}${cel.fone}`.replace(/\D/g, '') : '';

                        // Guardamos os DOIS telefones (aluno e responsável) separadamente:
                        // a decisão de qual usar (maioridade) é feita em tempo de leitura em
                        // analyzer.js, não aqui, pra não depender de re-sincronizar quando o
                        // aluno completa 18 anos.
                        telefones[idAlun] = {
                            telefoneAluno: telefoneAlunoLimpo || 'N/A',
                            telefoneResponsavel: respTelefoneLimpo || null,
                            nomeResponsavel: (responsavel && respTelefoneLimpo) ? (responsavel.nome || '') : null,
                            relacionamentoResponsavel: (responsavel && respTelefoneLimpo) ? (responsavel.relacionamento || '') : '',
                            nascimentoAluno: json.aluno.nascimento || ''
                        };
                        updated = true;
                    } else {
                        telefones[idAlun] = { telefoneAluno: 'N/A', telefoneResponsavel: null, nomeResponsavel: null, relacionamentoResponsavel: '', nascimentoAluno: '' };
                        updated = true;
                    }
                }
            } catch (e) {
                console.error(`[Sync] Erro ao buscar telefone do aluno ${idAlun}:`, e.message);
            }
        }
        
        checked++;
        if (checked % 50 === 0) {
            syncStatus.progress = 20 + 80 + Math.min(0, checked); // Prevent bar from moving backwards
            console.log(`[Sync] Telefones verificados: ${checked}/${activeAlunos.length}`);
        }
    }

    if (updated) {
        fs.writeFileSync(telefonesCachePath, JSON.stringify(telefones, null, 2));
        console.log(`[Sync] Base de telefones atualizada.`);
    }
}

async function runFullSync(token, cacheDir) {
    if (syncStatus.isSyncing) return;
    
    // Ensure cache directory exists
    if (!fs.existsSync(cacheDir)) {
        fs.mkdirSync(cacheDir, { recursive: true });
    }

    syncStatus.isSyncing = true;
    syncStatus.progress = 0;
    syncStatus.total = 0;
    syncStatus.currentTask = 'Baixando lista principal de turmas...';

    try {
        console.log(`[Sync] Iniciando sincronização apenas leitura da Kaits...`);
        
        // 1. Fetch main classes list (acao=moviment is READ-ONLY)
        const resTurmas = await fetchKaits('https://api.kaits.com.br/matriculas/', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
            body: `token=${encodeURIComponent(token)}&acao=moviment`
        });
        
        if (!resTurmas.ok) {
            throw new Error(`HTTP ${resTurmas.status} ao obter turmas`);
        }

        const rawTurmas = await parseKaitsResponse(resTurmas, 'Sync Turmas');
        setCache(cacheDir, 'turmas', rawTurmas);
        
        let parsedData = rawTurmas;
        if (rawTurmas.data) {
            try { parsedData = JSON.parse(rawTurmas.data); } catch(e){}
        }
        
        let matriculas = [];
        if (parsedData.sucesso === "1" && Array.isArray(parsedData.matriculas)) {
            matriculas = parsedData.matriculas;
        } else if (Array.isArray(parsedData)) {
            matriculas = parsedData;
        }
        
        const uniqueTurmas = new Set();
        matriculas.forEach(m => {
            const tipo = m.tipo ? m.tipo.trim() : "";
            // tipo empty means active/frequent student enrollment
            if (tipo === "" && m.idTurm) {
                uniqueTurmas.add(m.idTurm);
            }
        });
        const turmasList = Array.from(uniqueTurmas);
        
        if (turmasList.length === 0) {
            syncStatus.currentTask = 'Nenhuma turma ativa encontrada para sincronizar.';
            syncStatus.isSyncing = false;
            return;
        }

        console.log(`[Sync] Encontradas ${turmasList.length} turmas com alunos ativos.`);
        const aulasToFetch = new Set();
        
        // 2. Fetch class schedules (acao=aulasTurma is READ-ONLY)
        for (let i = 0; i < turmasList.length; i++) {
            const idTurm = turmasList[i];
            if (!idTurm) continue;
            
            syncStatus.currentTask = `Mapeando grade da turma ${i + 1}/${turmasList.length}...`;
            syncStatus.progress = Math.round(((i + 1) / turmasList.length) * 20); // First 20% of progress bar
            
            try {
                const resAulas = await fetchKaits('https://api.kaits.com.br/aulas/', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
                    body: `token=${encodeURIComponent(token)}&acao=aulasTurma&idTurm=${idTurm}`
                });
                
                if (resAulas.ok) {
                    const rawAulas = await parseKaitsResponse(resAulas);
                    setCache(cacheDir, `aulas_basico_${idTurm}`, rawAulas);
                    
                    let decAulas = rawAulas;
                    if (rawAulas.data) {
                        try { decAulas = JSON.parse(rawAulas.data); } catch(e){}
                    }
                    
                    if (decAulas.sucesso === "1" && Array.isArray(decAulas.aulas)) {
                        decAulas.aulas.forEach(a => aulasToFetch.add(a.idAula));
                    }
                }
            } catch (e) {
                console.error(`[Sync] Erro ao buscar grade para turma ${idTurm}:`, e.message);
            }
        }

        console.log(`[Sync] Mapeamento concluído. Encontradas ${aulasToFetch.size} aulas no total.`);
        
        const aulasArray = Array.from(aulasToFetch);
        syncStatus.total = aulasArray.length;
        
        // 3. Fetch details for each individual lesson (acao=umaAula is READ-ONLY)
        for (let j = 0; j < aulasArray.length; j++) {
            const idAula = aulasArray[j];
            
            // Scaled progress from 20% to 100%
            syncStatus.progress = 20 + Math.round((j / syncStatus.total) * 80);
            syncStatus.currentTask = `Baixando detalhes da aula ${j + 1} de ${syncStatus.total}...`;
            
            // Read cache to decide if we should skip
            const cached = getCache(cacheDir, `aula_detalhe_${idAula}`);
            if (cached) {
                let dData = cached;
                if (cached.data) try { dData = JSON.parse(cached.data); } catch(e){}
                const dataAula = (dData.data || '').replace(/'/g, '').trim();
                
                let skipDownload = true;
                if (dataAula) {
                    const pDate = dataAula.split('-');
                    const cDate = pDate.length === 3 ? new Date(`${pDate[0]}-${pDate[1]}-${pDate[2]}T12:00:00Z`) : new Date(dataAula);
                    const now = new Date();
                    const diffDays = (now - cDate) / (1000 * 60 * 60 * 24);
                    
                    // Re-download classes from the last 15 days to guarantee we get updated presences
                    if (diffDays <= 15) {
                        skipDownload = false;
                    }
                }
                
                if (skipDownload) continue;
            }
            
            try {
                const responseSingle = await fetchKaits('https://api.kaits.com.br/aulas/', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
                    body: `token=${encodeURIComponent(token)}&acao=umaAula&idAula=${idAula}`
                });
                
                if (responseSingle.ok) {
                    const rawSingle = await parseKaitsResponse(responseSingle, `Aula ${idAula}`);
                    setCache(cacheDir, `aula_detalhe_${idAula}`, rawSingle);
                }
            } catch (e) {
                console.error(`[Sync] Erro ao baixar aula ${idAula}:`, e.message);
            }
        }
        
        syncStatus.currentTask = 'Sincronizando contatos dos alunos ativos...';
        await syncTelefones(cacheDir, token, matriculas);
        
        syncStatus.currentTask = 'Sincronização 100% concluída com sucesso!';
        syncStatus.lastSyncTime = new Date().toISOString();
        console.log(`[Sync] Sincronização concluída.`);
    } catch (e) {
        console.error(`[Sync] Erro crítico na sincronização:`, e);
        syncStatus.currentTask = `Erro: ${e.message}`;
    } finally {
        syncStatus.isSyncing = false;
    }
}

module.exports = {
    syncStatus,
    runFullSync,
    getCache
};
