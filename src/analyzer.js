const fs = require('fs');
const path = require('path');

// Helper to clean and split student names (Kaits formatting: "Student Name - Codename")
function splitStudentName(fullName) {
    if (!fullName) return { nome: 'Desconhecido', codinome: '' };
    
    // Remove leading asterisks
    let clean = fullName.trim().replace(/^\*/, '').trim();
    
    if (clean.includes(' - ')) {
        const parts = clean.split(' - ');
        const nome = parts[0].trim();
        const codinome = parts.slice(1).join(' - ').trim();
        return { nome, codinome };
    }
    
    return { nome: clean, codinome: '' };
}

// Helper to format Brazilian phone numbers to (DD) 9XXXX-XXXX or (DD) XXXX-XXXX
function formatPhoneNumber(num) {
    if (!num) return '';
    let clean = num.replace(/\D/g, '');
    
    // Remove Brazil code 55 if present
    if (clean.startsWith('55') && clean.length > 10) {
        clean = clean.substring(2);
    }
    
    if (clean.length === 11) {
        return `(${clean.substring(0, 2)}) ${clean.substring(2, 7)}-${clean.substring(7)}`;
    } else if (clean.length === 10) {
        return `(${clean.substring(0, 2)}) ${clean.substring(2, 6)}-${clean.substring(6)}`;
    }
    
    return num;
}

// Helper to load synced phones from telefones.json
function loadTelefones(cacheDir) {
    const p = path.join(cacheDir, 'telefones.json');
    if (fs.existsSync(p)) {
        try {
            const data = JSON.parse(fs.readFileSync(p, 'utf8'));
            const count = Object.keys(data).length;
            console.log(`[OK] Telefones carregados com sucesso de: telefones.json (${count} registros)`);
            return data;
        } catch (e) {
            console.error(`Erro ao ler telefones.json:`, e.message);
        }
    }
    console.log(`[Aviso] Arquivo telefones.json não encontrado.`);
    return {};
}

let cachedResult = null;
let lastCacheTime = 0;
const CACHE_TTL = 30000; // 30 segundos de cache

function getCriticalStudents(cacheDir) {
    if (cachedResult && (Date.now() - lastCacheTime < CACHE_TTL)) {
        return cachedResult;
    }

    const criticos = [];
    const alunosMap = {};
    const telefonesMap = loadTelefones(cacheDir);
    const matriculasAtivas = new Set();
    const matriculasInfo = {};
    const turmasFile = path.join(cacheDir, 'turmas.json');
    
    if (fs.existsSync(turmasFile)) {
        try {
            const rawTurmas = JSON.parse(fs.readFileSync(turmasFile, 'utf8'));
            let parsedTurmas = rawTurmas;
            if (rawTurmas.data) {
                try { parsedTurmas = JSON.parse(rawTurmas.data); } catch(e){}
            }
            const matriculasArray = Array.isArray(parsedTurmas.matriculas) ? parsedTurmas.matriculas : (Array.isArray(parsedTurmas) ? parsedTurmas : []);
            
            for (const m of matriculasArray) {
                const tipo = m.tipo ? m.tipo.trim() : "";
                matriculasInfo[m.idMatric] = m.idAlun;
                if (tipo === "") {
                    matriculasAtivas.add(`${m.idMatric}_${m.idTurm}`);
                }
            }
        } catch (e) {
            console.error("Erro ao ler turmas.json para filtro de ativos:", e);
        }
    }

    if (!fs.existsSync(cacheDir)) {
        return { criticos: [], totalAnalisados: 0, hasContacts: Object.keys(telefonesMap).length > 0 };
    }

    const files = fs.readdirSync(cacheDir);
    const detalheFiles = files.filter(f => f.startsWith('aula_detalhe_'));

    for (const file of detalheFiles) {
        const filePath = path.join(cacheDir, file);
        let rawData;
        try { rawData = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch(e) { continue; }
        
        let aulaData = rawData;
        if (rawData && rawData.data) {
            try { aulaData = JSON.parse(rawData.data); } catch(e){}
        }
        
        if (!aulaData) continue;
        
        // Only process absences if the class was "realizada" (completed)
        if (aulaData.status !== 'realizada') continue;
        
        if (!aulaData.alunos || !Array.isArray(aulaData.alunos)) continue;
        
        const dataAula = (aulaData.data || '').replace(/'/g, '').trim();
        const idTurma = aulaData.turma || '';
        const nomeTurma = aulaData.nome || aulaData.turmaNome || '';
        const curriculo = aulaData.curriculo || '';
        
        for (const aluno of aulaData.alunos) {
            // Skip students who are no longer active in THIS SPECIFIC class
            if (matriculasAtivas.size > 0 && !matriculasAtivas.has(`${aluno.idMatric}_${idTurma}`)) {
                continue;
            }

            const key = aluno.idMatric + '||' + nomeTurma;
            if (!alunosMap[key]) {
                const { nome } = splitStudentName(aluno.nome);
                alunosMap[key] = {
                    idMatric: aluno.idMatric,
                    idAlun: matriculasInfo[aluno.idMatric] || '',
                    nome: aluno.nome,
                    aulas: []
                };
            }
            
            if (aluno.pres !== undefined && aluno.pres !== '') {
                alunosMap[key].aulas.push({
                    data: dataAula,
                    pres: String(aluno.pres),
                    nomeTurma: nomeTurma,
                    curriculo: curriculo,
                    just: aluno.just || '',
                    justNome: aluno.justNome || ''
                });
            }
        }
    }


    for (const key in alunosMap) {
        const aluno = alunosMap[key];
        
        // Sort classes chronologically in descending order (most recent first)
        aluno.aulas.sort((a, b) => {
            const pA = a.data.split('-');
            const dataA = pA.length === 3 ? `${pA[0]}-${pA[1]}-${pA[2]}` : a.data;
            const pB = b.data.split('-');
            const dataB = pB.length === 3 ? `${pB[0]}-${pB[1]}-${pB[2]}` : b.data;
            return dataB.localeCompare(dataA);
        });
        
        let faltasConsecutivas = 0;
        let lastTurma = '';
        let temJustificativa = false;
        const aulasPerdidas = [];
        
        for (const aula of aluno.aulas) {
            if (aula.pres === '0') {
                if ((aula.just && aula.just !== '0' && aula.just !== '') || (aula.justNome && aula.justNome !== '')) {
                    temJustificativa = true;
                }
                
                faltasConsecutivas++;
                if (faltasConsecutivas === 1) lastTurma = aula.nomeTurma;
                aulasPerdidas.push({
                    data: aula.data,
                    turma: aula.nomeTurma,
                    curriculo: aula.curriculo || 'Aula Regular'
                });
            } else if (aula.pres === '1') {
                break;
            }
        }
        
        if (faltasConsecutivas >= 2 && !temJustificativa) {
            const { nome, codinome } = splitStudentName(aluno.nome);
            
            // Get phone native from cache
            let rawPhone = telefonesMap[aluno.idAlun] || '';
            if (rawPhone === 'N/A') rawPhone = ''; // Clean up placeholder
            
            criticos.push({
                idMatric: aluno.idMatric,
                idAlun: aluno.idAlun,
                nomeCompleto: aluno.nome,
                nome: nome,
                codinome: codinome,
                telefone: rawPhone ? formatPhoneNumber(rawPhone) : '',
                rawTelefone: rawPhone,
                faltasConsecutivas: faltasConsecutivas,
                aulasPerdidas: aulasPerdidas,
                ultimaTurma: lastTurma || 'Desconhecida',
                ultimoCurriculo: aulasPerdidas.length > 0 ? aulasPerdidas[0].curriculo : 'Desconhecido',
                ultimaDataFalta: aluno.aulas[0] ? aluno.aulas[0].data : ''
            });
        }
    }
    
    criticos.sort((a, b) => b.faltasConsecutivas - a.faltasConsecutivas);
    
    const uniqueStudents = new Set();
    for (const key in alunosMap) {
        uniqueStudents.add(alunosMap[key].idMatric);
    }
    
    cachedResult = {
        criticos,
        totalAnalisados: uniqueStudents.size,
        hasContacts: Object.keys(telefonesMap).length > 0
    };
    lastCacheTime = Date.now();
    
    return cachedResult;
}

module.exports = {
    getCriticalStudents
};
