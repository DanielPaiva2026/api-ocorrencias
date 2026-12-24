import { Module, forwardRef } from '@nestjs/common';
import { OcorrenciasController } from './ocorrencias.controller';
import { OcorrenciasService } from './ocorrencias.service';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { DocumentosCronService } from './documentos.cron';
import { ClubeModule } from '../clube/clube.module';

@Module({
  imports: [WhatsappModule, forwardRef(() => ClubeModule)],
  controllers: [OcorrenciasController],
  providers: [OcorrenciasService, DocumentosCronService],
  exports: [OcorrenciasService]
})
export class OcorrenciasModule {}
