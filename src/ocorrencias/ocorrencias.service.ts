import { Inject, Injectable, forwardRef } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

import { WhatsappService } from '../whatsapp/whatsapp.service';
import { ClubeService } from '../clube/clube.service';

@Injectable()
export class OcorrenciasService {
  constructor(
    private prisma: PrismaService,
    private whatsapp: WhatsappService,
    @Inject(forwardRef(() => ClubeService))
    private clubeService: ClubeService,
  ) {}

  private async getHorarioEntradaColab(tx: any, colabId: string): Promise<{ hora: number, minuto: number }> {
    const alocacao = await tx.alocacao.findFirst({
      where: { colab_id: colabId },
      include: { posto: true, colab: true }
    });
    
    if (alocacao) {
      const textos = [
        alocacao.posto.descricao_escala,
        alocacao.posto.horas_diarias
      ];
      for (const texto of textos) {
        if (!texto) continue;
        const match = texto.match(/\b([01]?\d|2[0-3])[:hH]([0-5]\d)?\b/);
        if (match) {
           return {
             hora: parseInt(match[1], 10),
             minuto: match[2] ? parseInt(match[2], 10) : 0
           };
        }
      }
    } else {
      const colab = await tx.dBColab.findUnique({ where: { id: colabId } });
      if (colab) {
         // turno_base foi removido, então não conseguimos extrair horário de entrada pelo colab diretamente sem alocação
         // podemos retornar o padrão abaixo
      }
    }
    return { hora: 8, minuto: 0 };
  }

  async create(data: any) {
    const ocorrencia = await this.prisma.fluxoCorretivo.create({ data });
    
    if (ocorrencia.colab_id && (ocorrencia.tipo === 'Ausência' || ocorrencia.tipo === 'Falta' || ocorrencia.tipo === 'Atraso')) {
      const colab = await this.prisma.dBColab.findUnique({
        where: { id: ocorrencia.colab_id },
        select: { nome: true }
      });
      const nomeColab = colab?.nome || 'Colaborador';
      
      const mensagemCatraca = `⚠️ O colaborador ${nomeColab} teve uma Ocorrência do tipo "${ocorrencia.tipo}" registrada. Aviso de Catraca: Ele está bloqueado e não poderá assumir o posto de trabalho até que apresente o documento comprobatório/justificativa.`;
      
      // Busca o posto do colaborador para enviar aos supervisores (pega a primeira alocação)
      const alocacao = await this.prisma.alocacao.findFirst({
        where: { colab_id: ocorrencia.colab_id }
      });
      const postoId = alocacao ? alocacao.posto_id : null;

      try {
        await this.whatsapp.notifyGestores(postoId, mensagemCatraca);
      } catch (e) {
        console.error('Erro ao enviar whatsapp da catraca:', e);
      }

      await this.clubeService.sincronizarOcorrenciaComPresencaEPontos({
        colabId: ocorrencia.colab_id,
        tipo: ocorrencia.tipo,
        data: ocorrencia.data,
        origem: ocorrencia.origem || 'SISTEMA',
        observacao: ocorrencia.observacao,
        ocorrenciaId: ocorrencia.id,
        isentaPerdaPontos: ocorrencia.isenta_perda_pontos,
        documentoEntregue: ocorrencia.documento_entregue,
      });
    }

    return ocorrencia;
  }

  async calcularTipoApontamento(colabId: string): Promise<string> {
    const colab = await this.prisma.dBColab.findUnique({
      where: { id: colabId },
      include: { alocacoes: { include: { posto: true } } }
    });
    if (!colab) return 'Extra';

    const tipoContrato = (colab.tipo_contratacao || '').toUpperCase();
    if (tipoContrato.includes('INTERMITENTE')) return 'Trabalho Intermitente';

    let horasContratadas = 44;
    if (colab.horas_contratadas) {
      const match = colab.horas_contratadas.match(/(\d+)/);
      if (match) horasContratadas = parseInt(match[1], 10);
    }

    if (colab.alocacoes.some(a => a.posto.descricao_escala?.includes('12x36')) || horasContratadas >= 44) {
      return 'Extra';
    }

    // Regra < 44h: O ideal é bater as horas reais da semana.
    // Como não temos a duração exata do apontamento neste loop simplificado, apontamos
    // Trabalho Normal e o excedente a 44h semanais é tratado no fechamento/relatório.
    return 'Trabalho Normal';
  }

  async processWebhook(payload: any) {
    // Exemplo de payload esperado da integração do WhatsApp:
    // { colab_id: "...", tipo: "Falta", observacao: "Enviado pelo WhatsApp" }
    
    // Aqui processamos o payload e mapeamos para o banco
    const novaOcorrencia = await this.prisma.fluxoCorretivo.create({
      data: {
        colab_id: payload.colab_id,
        tipo: payload.tipo,
        data: new Date(),
        observacao: payload.observacao || 'Registrado via Webhook/WhatsApp',
        origem: 'WHATSAPP',
      }
    });

    if (novaOcorrencia.colab_id) {
      await this.clubeService.sincronizarOcorrenciaComPresencaEPontos({
        colabId: novaOcorrencia.colab_id,
        tipo: novaOcorrencia.tipo,
        data: novaOcorrencia.data,
        origem: 'WHATSAPP',
        observacao: novaOcorrencia.observacao,
        ocorrenciaId: novaOcorrencia.id,
        isentaPerdaPontos: novaOcorrencia.isenta_perda_pontos,
        documentoEntregue: novaOcorrencia.documento_entregue,
      });
    }

    return novaOcorrencia;
  }

  findAll() {
    return this.prisma.fluxoCorretivo.findMany({
        include: { colab: true }
    });
  }

  resolve(id: string) {
    return this.prisma.fluxoCorretivo.update({
      where: { id },
      data: { resolvido: true },
    });
  }

  async anexarDocumento(id: string, urlDocumento?: string) {
    return this.prisma.fluxoCorretivo.update({
      where: { id },
      data: {
        documento_entregue: true,
        resolvido: true,
        url_documento: urlDocumento || null
      }
    });
  }

  async converterParaInjustificada(id: string, sancao: string) {
    return this.prisma.fluxoCorretivo.update({
      where: { id },
      data: {
        motivo_falta: 'Sem Justificativa',
        sancao: sancao,
        resolvido: true,
        documento_exigido: false // já que foi convertida, não exige mais documento de saúde
      }
    });
  }

  async getPendenciasDocumentos() {
    return this.prisma.fluxoCorretivo.findMany({
      where: {
        documento_exigido: true,
        documento_entregue: false,
        resolvido: false,
      },
      include: { colab: true },
      orderBy: { prazo_documento: 'asc' }
    });
  }

  async resolverPendenciaDocumento(id: string, sancao: string, entregouDocumento: boolean = false, url_documento: string | null = null) {
    return this.prisma.$transaction(async (tx) => {
      if (entregouDocumento) {
        return tx.fluxoCorretivo.update({
          where: { id },
          data: {
            documento_entregue: true,
            resolvido: true,
            observacao: 'Atestado entregue. Pendência resolvida.',
            url_documento
          }
        });
      }

      const ocorrencia = await tx.fluxoCorretivo.update({
        where: { id },
        data: {
          motivo_falta: 'Sem Justificativa (Atestado não apresentado)',
          documento_exigido: false,
          resolvido: true,
          observacao: 'Convertida em Falta Funcional por não entrega de atestado no prazo.'
        }
      });

      if (sancao && sancao !== 'Nenhuma') {
        let diasAfastamento = 0;
        let motivoAfastamento = '';
        
        if (sancao.includes('Suspensão')) {
          diasAfastamento = 1;
          if (sancao.includes('2 Dias')) diasAfastamento = 2;
          if (sancao.includes('3 Dias')) diasAfastamento = 3;
          motivoAfastamento = 'Suspensão';
        }

        await tx.fluxoCorretivo.create({
           data: {
              colab_id: ocorrencia.colab_id,
              tipo: 'Falta', 
              data: new Date(),
              sancao: sancao,
              observacao: `Sanção aplicada por não apresentação de atestado físico ref. a ausência do dia ${ocorrencia.data.toLocaleDateString('pt-BR')}.`,
              origem: 'SISTEMA',
              motivo_falta: 'Falta Funcional',
              resolvido: true
           }
        });

        if (diasAfastamento > 0 && ocorrencia.colab_id) {
            const dataFim = new Date();
            dataFim.setDate(dataFim.getDate() + (diasAfastamento - 1));
            const dataRetorno = new Date(dataFim);
            dataRetorno.setDate(dataRetorno.getDate() + 1);
            const horario = await this.getHorarioEntradaColab(tx, ocorrencia.colab_id);
            dataRetorno.setUTCHours(horario.hora + 3, horario.minuto, 0, 0); // Fuso horário de Brasília
            
            await tx.afastamento.create({
                data: {
                    colab_id: ocorrencia.colab_id,
                    motivo: motivoAfastamento,
                    data_inicio: new Date(),
                    data_fim: dataFim,
                    data_retorno_prevista: dataRetorno,
                    observacao: `Suspensão por falta de atestado (Falta Funcional).`
                }
            });
            
            await tx.dBColab.update({
               where: { id: ocorrencia.colab_id },
               data: { situacao_disponibilidade: motivoAfastamento }
            });
        }
      }

      console.log(`[WHATSAPP ALERT LOG] Enviando notificação para o gestor:
        "O colaborador ID ${ocorrencia.colab_id} não apresentou o atestado físico no prazo.
         Resolução aplicada: ${sancao}".`);

      return ocorrencia;
    });
  }

  async getSancaoSugerida(colabId: string, tipo: string) {
    let tiposQuery = [tipo];
    const naoCumprimentoTipos = ['Atraso', 'Sair mais cedo', 'Saída Antecipada', 'Jornada Incompleta', 'Chegar mais tarde', 'Não cumprimento de Horário'];
    if (naoCumprimentoTipos.includes(tipo)) {
      tiposQuery = naoCumprimentoTipos;
    }

    const todasOcorrencias = await this.prisma.fluxoCorretivo.findMany({
      where: { colab_id: colabId, tipo: { in: tiposQuery } },
      orderBy: { data: 'desc' }
    });

    const total_ocorrencias = todasOcorrencias.length;
    const ultima_ocorrencia = todasOcorrencias.length > 0 ? todasOcorrencias[0].data : null;

    const sancoes = todasOcorrencias.filter(o => o.sancao && o.sancao !== 'Nenhuma').sort((a, b) => new Date(a.data).getTime() - new Date(b.data).getTime());
    const count_sancoes = sancoes.length;
    
    let sugerida = 'Informe';
    if (count_sancoes === 1) sugerida = 'Advertência';
    if (count_sancoes === 2) sugerida = 'Suspensão 1 Dia';
    if (count_sancoes === 3) sugerida = 'Suspensão 2 Dias';
    if (count_sancoes === 4) sugerida = 'Suspensão 3 Dias';
    if (count_sancoes >= 5) sugerida = 'Justa Causa';

    return { 
      total_ocorrencias,
      ultima_ocorrencia,
      historico_count: count_sancoes,
      sancao_sugerida: sugerida,
      historico: sancoes
    };
  }

  async registrarTratamentoAtraso(payload: any) {
    return this.prisma.$transaction(async (tx) => {
      // 1. Grava a ocorrência principal (Atraso ou Falta se não for pegar o posto)
      const tipoPrincipal = payload.vai_pegar_posto ? 'Atraso' : 'Falta';
      
      let observacao = payload.observacao || '';
      if (!payload.vai_pegar_posto) {
        observacao += ' | Não assumiu o posto. Substituto acionado.';
      }

      let documento_exigido = false;
      let prazo_documento = null;
      let resolvido = true;

      if (tipoPrincipal === 'Falta' && payload.motivo_falta) {
        const motivosComDoc = ['Doença', 'INSS', 'Doação de Sangue', 'Acompanhar Filho Médico'];
        if (motivosComDoc.includes(payload.motivo_falta)) {
          documento_exigido = true;
          if (payload.documento_entregue) {
            resolvido = true;
          } else {
            resolvido = false;
            const prazo = new Date();
            const horasPrazo = (payload.dias_afastamento && payload.dias_afastamento === 1) ? 24 : 48;
            prazo.setHours(prazo.getHours() + horasPrazo);
            prazo_documento = prazo;
          }
        }
      }

      const ocorrenciaPrincipal = await tx.fluxoCorretivo.create({
        data: {
          colab_id: payload.atrasado_colab_id,
          tipo: tipoPrincipal,
          data: new Date(),
          tempo_minutos: payload.tempo_atraso_minutos || null,
          sancao: payload.sancao || null,
          observacao: observacao,
          origem: 'SISTEMA',
          origem_informacao: payload.origem_informacao || null,
          motivo_falta: payload.motivo_falta || null,
          documento_exigido: documento_exigido,
          documento_entregue: payload.documento_entregue || false,
          prazo_documento: prazo_documento,
          resolvido: resolvido,
          url_documento: payload.url_documento || null
        }
      });

      // 2. Criação de Afastamento e atualização do status de disponibilidade
      let diasAfastamento = 0;
      let motivoAfastamento = '';

      if (payload.sancao && payload.sancao.includes('Suspensão')) {
        diasAfastamento = 1;
        if (payload.sancao.includes('2 Dias')) diasAfastamento = 2;
        if (payload.sancao.includes('3 Dias')) diasAfastamento = 3;
        motivoAfastamento = 'Suspensão';
      } else if (payload.dias_afastamento && payload.dias_afastamento > 0 && tipoPrincipal === 'Falta') {
        diasAfastamento = payload.dias_afastamento;
        motivoAfastamento = payload.motivo_falta === 'INSS' ? 'INSS' : (documento_exigido ? 'Atestado' : 'Falta');
      }

      if (diasAfastamento > 0) {
        const dataFim = new Date();
        dataFim.setDate(dataFim.getDate() + (diasAfastamento - 1));
        const dataRetorno = new Date(dataFim);
        dataRetorno.setDate(dataRetorno.getDate() + 1);
        const horario = await this.getHorarioEntradaColab(tx, payload.atrasado_colab_id);
        dataRetorno.setUTCHours(horario.hora + 3, horario.minuto, 0, 0); // Fuso horario de Brasilia

        const pad = (n: number) => n.toString().padStart(2, '0');
        const dataRetornoString = `${pad(dataRetorno.getDate())}/${pad(dataRetorno.getMonth() + 1)}/${dataRetorno.getFullYear()}`;

        await tx.afastamento.create({
          data: {
            colab_id: payload.atrasado_colab_id,
            motivo: motivoAfastamento,
            data_inicio: new Date(),
            data_fim: dataFim,
            data_retorno_prevista: dataRetorno,
            observacao: payload.sancao || observacao || null,
          }
        });

        await tx.dBColab.update({
          where: { id: payload.atrasado_colab_id },
          data: { 
             situacao_disponibilidade: motivoAfastamento,
             data_retorno: dataRetornoString
          }
        });
      }

      // 3. Grava as ocorrências Extra (substitutos ou porteiro que aguardou)
      const extras = [];
      if (payload.vai_pegar_posto && payload.gerar_extra && payload.extra_colab_id) {
        // Caso simples: atrasou mas vai pegar o posto. Extra para quem aguardou.
        const extra = await tx.fluxoCorretivo.create({
          data: {
            colab_id: payload.extra_colab_id,
            tipo: 'Extra',
            data: new Date(),
            tempo_minutos: payload.extra_tempo_minutos || null,
            observacao: `Aguardou substituição devido a atraso do colaborador.`,
            origem: 'SISTEMA',
            resolvido: true
          }
        });
        extras.push(extra);
      } else if (!payload.vai_pegar_posto && payload.substitutos && Array.isArray(payload.substitutos)) {
        // Multiplos substitutos para os dias da falta/suspensão
        for (const sub of payload.substitutos) {
          const isLongo = payload.is_afastamento_longo;
          
          const subDate = new Date(sub.data);
          
          let dataFim = undefined;
          if (isLongo && payload.dias_afastamento) {
             dataFim = new Date(subDate);
             dataFim.setDate(dataFim.getDate() + payload.dias_afastamento);
          }

          let tipoSubstituto = isLongo ? 'Alocada' : 'Extra';
          if (!isLongo) {
            if (sub.gerar_extra === false) {
              tipoSubstituto = 'Substituição';
            } else {
              tipoSubstituto = await this.calcularTipoApontamento(sub.colab_id);
            }
          }

          const extra = await tx.fluxoCorretivo.create({
            data: {
              colab_id: sub.colab_id,
              tipo: tipoSubstituto,
              data: subDate,
              prazo_documento: dataFim,
              tempo_minutos: null,
              observacao: payload.observacao_substituto || `Acionado como substituto devido a falta/suspensão do titular.`,
              origem: 'SISTEMA',
              resolvido: true
            }
          });
          extras.push(extra);
        }

        // 3.B. Criar Ocorrência de Treinamento NR se necessário
        if (payload.observacao_substituto && payload.observacao_substituto.includes('[ATENÇÃO: Necessita Treinamento NR]')) {
          const subsUnicos = Array.from(new Set(payload.substitutos.map((s: any) => s.colab_id)));
          for (const subId of subsUnicos) {
            await tx.fluxoCorretivo.create({
              data: {
                colab_id: subId as string,
                tipo: 'Treinamento NR',
                data: new Date(),
                observacao: 'Falta certificação NR32/NR35 para o posto recém-assumido. Necessário agendar treinamento.',
                origem: 'SISTEMA',
                resolvido: false
              }
            });
          }
        }

        // Lógica de realocação se for longo prazo
        if (payload.is_afastamento_longo && payload.substitutos.length > 0) {
           const alocacaoAtual = await tx.alocacao.findFirst({
             where: { colab_id: payload.atrasado_colab_id }
           });
           
           const subId = payload.substitutos[0].colab_id;

           if (alocacaoAtual) {
              await tx.alocacao.update({
                where: { id: alocacaoAtual.id },
                data: { colab_id: subId }
              });
           }

           const dataFimCalculada = new Date();
           if (payload.dias_afastamento) {
              dataFimCalculada.setDate(dataFimCalculada.getDate() + payload.dias_afastamento);
           }
           const pad2 = (n: number) => n.toString().padStart(2, '0');
           const dataFimStr = `${pad2(dataFimCalculada.getDate())}/${pad2(dataFimCalculada.getMonth() + 1)}/${dataFimCalculada.getFullYear()}`;

           await tx.dBColab.update({
              where: { id: subId },
              data: {
                 situacao_disponibilidade: 'Alocada (Substituição)',
                 data_retorno: dataFimStr,
                 observacao_retorno: `Cobrindo afastamento de ${payload.nome_titular || 'Titular'}`
              }
           });
         }
      }

      // 4. Grava os Descontos no Cliente se houver
      if (payload.descontos_cliente && Array.isArray(payload.descontos_cliente)) {
         for (const desc of payload.descontos_cliente) {
            await tx.descontoCliente.create({
               data: {
                  cliente_id: desc.cliente_id,
                  posto_id: desc.posto_id,
                  colab_faltante_id: desc.colab_faltante_id,
                  data: new Date(desc.data),
                  motivo: desc.motivo,
                  cliente_avisado: desc.cliente_avisado
               }
            });
         }
      }

      // Notifica o gestor via WhatsApp sobre a ocorrência (Falta ou Atraso)
      const colabAtrasado = await tx.dBColab.findUnique({
        where: { id: payload.atrasado_colab_id },
        select: { nome: true }
      });
      const nomeColab = colabAtrasado?.nome || 'Colaborador';
      
      const mensagemGestor = `[SISTEMA RH] Atenção Gestor: Foi registrada uma ocorrência de "${tipoPrincipal}" para o colaborador ${nomeColab}. Observação: ${observacao}`;
      
      try {
        await this.whatsapp.sendMessage('5524981151562', mensagemGestor);
      } catch (e) {
        console.error('Erro ao enviar whatsapp para o gestor:', e);
      }

      return { ocorrenciaPrincipal, extras };
    });
  }

  async registrarTratamentoJornadaIncompleta(payload: any) {
    return this.prisma.$transaction(async (tx) => {
      // 1. Grava a ocorrência principal
      const tipoPrincipal = payload.tipo_jornada; // 'Sair mais cedo' ou 'Chegar mais tarde'
      
      let observacao = payload.observacao || '';
      
      let documento_exigido = !payload.enviou_atestado;
      let prazo_documento = null;
      let resolvido = true;

      if (documento_exigido) {
        resolvido = false;
            const prazo = new Date();
            const horasPrazo = (payload.dias_afastamento && payload.dias_afastamento === 1) ? 24 : 48;
            prazo.setHours(prazo.getHours() + horasPrazo);
            prazo_documento = prazo;
      } else {
         observacao += ' | Atestado de Comparecimento entregue.';
      }

      const ocorrenciaPrincipal = await tx.fluxoCorretivo.create({
        data: {
          colab_id: payload.colab_id,
          tipo: tipoPrincipal,
          data: new Date(),
          tempo_minutos: payload.tempo_minutos || null,
          sancao: payload.sancao || null,
          observacao: observacao,
          origem: 'SISTEMA',
          documento_exigido: documento_exigido,
          documento_entregue: payload.enviou_atestado || false,
          prazo_documento: prazo_documento,
          resolvido: resolvido,
          url_documento: payload.url_documento || null
        }
      });

      // 2. Criação de Afastamento se tiver Suspensão
      let diasAfastamento = 0;
      let motivoAfastamento = '';

      if (payload.sancao && payload.sancao.includes('Suspensão')) {
        diasAfastamento = 1;
        if (payload.sancao.includes('2 Dias')) diasAfastamento = 2;
        if (payload.sancao.includes('3 Dias')) diasAfastamento = 3;
        motivoAfastamento = 'Suspensão';
      }

      if (diasAfastamento > 0) {
        const dataFim = new Date();
        dataFim.setDate(dataFim.getDate() + (diasAfastamento - 1));
        const dataRetorno = new Date(dataFim);
        dataRetorno.setDate(dataRetorno.getDate() + 1);
        const horario = await this.getHorarioEntradaColab(tx, payload.colab_id);
        dataRetorno.setUTCHours(horario.hora + 3, horario.minuto, 0, 0); // Fuso horario de Brasilia

        const pad = (n: number) => n.toString().padStart(2, '0');
        const dataRetornoString = `${pad(dataRetorno.getDate())}/${pad(dataRetorno.getMonth() + 1)}/${dataRetorno.getFullYear()}`;

        await tx.afastamento.create({
          data: {
            colab_id: payload.colab_id,
            motivo: motivoAfastamento,
            data_inicio: new Date(),
            data_fim: dataFim,
            data_retorno_prevista: dataRetorno,
            observacao: payload.sancao || observacao || null,
          }
        });

        await tx.dBColab.update({
          where: { id: payload.colab_id },
          data: { 
             situacao_disponibilidade: motivoAfastamento,
             data_retorno: dataRetornoString
          }
        });
      }

      // 3. Grava a ocorrência Extra se precisar de cobertura e escolheu substituto
      const extras = [];
      if (payload.precisa_cobertura && payload.substituto_id) {
        const extra = await tx.fluxoCorretivo.create({
          data: {
            colab_id: payload.substituto_id,
            tipo: 'Extra',
            data: new Date(),
            tempo_minutos: payload.tempo_minutos || null,
            observacao: `Acionado para cobertura parcial devido a Jornada Incompleta (${tipoPrincipal}).`,
            origem: 'SISTEMA',
            resolvido: true
          }
        });
        extras.push(extra);
      }

      return { ocorrenciaPrincipal, extras };
    });
  }

  update(id: string, data: any) {
    return this.prisma.fluxoCorretivo.update({
      where: { id },
      data,
    });
  }

  remove(id: string) {
    return this.prisma.fluxoCorretivo.delete({
      where: { id },
    });
  }
}