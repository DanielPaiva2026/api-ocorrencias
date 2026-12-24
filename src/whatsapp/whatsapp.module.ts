import { Global, Module, forwardRef } from '@nestjs/common';
import { WhatsappService } from './whatsapp.service';
import { WhatsappController } from './whatsapp.controller';
import { AiService } from './ai.service';
import { DisponibilidadeModule } from '../disponibilidade/disponibilidade.module';
import { ClubeModule } from '../clube/clube.module';

@Global()
@Module({
  imports: [DisponibilidadeModule, forwardRef(() => ClubeModule)],
  controllers: [WhatsappController],
  providers: [WhatsappService, AiService],
  exports: [WhatsappService, AiService],
})
export class WhatsappModule {}
